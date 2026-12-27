//! Reserve frame memory before tungstenite sees the declared length. Deliver at
//! most one frame per read so the reservation follows the returned message.
//! All masking, UTF-8 checks, continuations and control handling remain in the codec.
use super::large_body::LargeBody;
use axum::response::{IntoResponse, Response};
use hyper_util::rt::TokioIo;
use std::{
    io::{self, Cursor},
    pin::Pin,
    task::{Context, Poll, ready},
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{
        handshake::derive_accept_key,
        protocol::{
            Role, WebSocketConfig,
            frame::{FrameHeader, coding::OpCode},
        },
    },
};

pub(super) type WebSocket = WebSocketStream<Metered<TokioIo<hyper::upgrade::Upgraded>>>;

pub(super) fn upgrade<F: std::future::Future<Output = ()> + Send + 'static>(
    upgrade: hyper::upgrade::OnUpgrade,
    key: Option<&http::HeaderValue>,
    limit: usize,
    run: impl FnOnce(WebSocket) -> F + Send + 'static,
) -> Response {
    tokio::spawn(async move {
        let Ok(io) = upgrade.await else { return };
        let cfg = WebSocketConfig::default()
            .max_frame_size(Some(limit))
            .max_message_size(Some(limit));
        let socket = WebSocketStream::from_raw_socket(
            Metered::new(TokioIo::new(io), limit),
            Role::Server,
            Some(cfg),
        )
        .await;
        run(socket).await
    });
    // The Axum extractor has already validated H1 Upgrade / H2 CONNECT.
    if let Some(key) = key {
        (
            http::StatusCode::SWITCHING_PROTOCOLS,
            [
                (http::header::UPGRADE, "websocket".to_owned()),
                (http::header::CONNECTION, "upgrade".to_owned()),
                (
                    http::header::SEC_WEBSOCKET_ACCEPT,
                    derive_accept_key(key.as_bytes()),
                ),
            ],
        )
            .into_response()
    } else {
        http::StatusCode::OK.into_response()
    }
}

pub(super) struct Metered<S> {
    inner: S,
    header: [u8; 14],
    filled: usize,
    offset: usize,
    remaining: usize,
    limit: usize,
    total: usize,
    discard: bool,
    permit: LargeBody,
}
impl<S> Metered<S> {
    fn new(inner: S, limit: usize) -> Self {
        Self {
            inner,
            header: [0; 14],
            filled: 0,
            offset: 0,
            remaining: 0,
            limit,
            total: 0,
            discard: false,
            permit: LargeBody::default(),
        }
    }
    pub(super) fn take_charge(&mut self) -> LargeBody {
        self.total = 0;
        std::mem::take(&mut self.permit)
    }
}
impl<S: AsyncRead + Unpin> AsyncRead for Metered<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        loop {
            if this.discard && this.remaining != 0 {
                let mut scratch = [0; 8192];
                let mut discard = ReadBuf::new(&mut scratch[..this.remaining.min(8192)]);
                ready!(Pin::new(&mut this.inner).poll_read(cx, &mut discard))?;
                if discard.filled().is_empty() {
                    return Poll::Ready(Ok(()));
                }
                this.remaining -= discard.filled().len();
                continue;
            }
            if this.offset < this.filled
                && (this.offset != 0 || this.remaining != 0 || this.discard)
            {
                let n = buf.remaining().min(this.filled - this.offset);
                buf.put_slice(&this.header[this.offset..this.offset + n]);
                this.offset += n;
                return Poll::Ready(Ok(()));
            }
            if this.remaining != 0 {
                let n = this.remaining.min(buf.remaining());
                let mut dst = ReadBuf::new(buf.initialize_unfilled_to(n));
                ready!(Pin::new(&mut this.inner).poll_read(cx, &mut dst))?;
                let read = dst.filled().len();
                buf.advance(read);
                this.remaining -= read;
                return Poll::Ready(Ok(()));
            }
            if this.offset == this.filled {
                this.filled = 0;
                this.offset = 0;
                this.discard = false;
            }
            // Never read beyond the header. Bytes from the next message
            // would otherwise be reserved against the current request.
            let need = if this.filled < 2 {
                2
            } else {
                2 + match this.header[1] & 127 {
                    126 => 2,
                    127 => 8,
                    _ => 0,
                } + if this.header[1] & 128 != 0 { 4 } else { 0 }
            };
            if this.filled < need {
                let mut header = ReadBuf::new(&mut this.header[this.filled..need]);
                ready!(Pin::new(&mut this.inner).poll_read(cx, &mut header))?;
                if header.filled().is_empty() {
                    return Poll::Ready(Ok(()));
                }
                this.filled += header.filled().len();
                continue;
            }
            let Some((head, len)) = FrameHeader::parse(&mut Cursor::new(&this.header[..need]))
                .map_err(io::Error::other)?
            else {
                return Poll::Ready(Err(io::Error::other("invalid websocket header")));
            };
            if len > this.limit as u64 {
                return Poll::Ready(Err(io::Error::other("frame too long")));
            }
            if head.mask.is_none() {
                return Poll::Ready(Err(io::Error::other("unmasked client data")));
            }
            this.remaining = len as usize;
            if matches!(head.opcode, OpCode::Data(_)) {
                this.total = this.total.saturating_add(this.remaining);
                if this.total > this.limit {
                    return Poll::Ready(Err(io::Error::other("message too big")));
                }
                if !this.permit.receive(this.total, "ws_receive") {
                    // Drain without allocating. Give the codec an empty fragment
                    // with identical flags; the busy marker is checked out of band
                    // and a rejected message never reaches the JSON parser.
                    this.header[1] = 128;
                    this.filled = 6;
                    this.discard = true;
                    continue;
                }
            } else if len > 125 {
                return Poll::Ready(Err(io::Error::other("invalid control length")));
            }
            let n = buf.remaining().min(this.filled);
            buf.put_slice(&this.header[..n]);
            this.offset = n;
            return Poll::Ready(Ok(()));
        }
    }
}
impl<S: AsyncWrite + Unpin> AsyncWrite for Metered<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, data)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{
        Message,
        protocol::frame::{Frame, coding::Data},
    };

    #[tokio::test]
    async fn split_headers_fragmented_payload_control_and_following_turn_are_independent() {
        let (a, b) = tokio::io::duplex(257);
        let mut client = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
        let mut server =
            WebSocketStream::from_raw_socket(Metered::new(b, 200_000), Role::Server, None).await;
        let write = async {
            client
                .send(Message::Frame(Frame::message(
                    "a".repeat(130),
                    OpCode::Data(Data::Text),
                    false,
                )))
                .await
                .unwrap();
            client.send(Message::Ping("ok".into())).await.unwrap();
            client
                .send(Message::Frame(Frame::message(
                    "b".repeat(70000),
                    OpCode::Data(Data::Continue),
                    true,
                )))
                .await
                .unwrap();
            client.send(Message::text("next")).await.unwrap();
        };
        let read = async {
            assert!(matches!(server.next().await, Some(Ok(Message::Ping(_)))));
            let first = server.next().await.unwrap().unwrap();
            assert_eq!(first.len(), 70130);
            assert_eq!(server.get_ref().total, 70130);
            assert!(!server.get_mut().take_charge().busy());
            assert_eq!(server.next().await.unwrap().unwrap(), Message::text("next"));
            assert_eq!(server.get_ref().total, 4);
        };
        tokio::join!(write, read);
    }
    #[tokio::test]
    async fn rejected_payload_is_drained_without_losing_the_next_message() {
        let (a, b) = tokio::io::duplex(128);
        let mut client = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
        let mut server =
            WebSocketStream::from_raw_socket(Metered::new(b, 90000), Role::Server, None).await;
        assert!(!server.get_mut().permit.receive(usize::MAX, "test"));
        tokio::join!(
            async {
                client.send(Message::text("x".repeat(87000))).await.unwrap();
                client.send(Message::text("y")).await.unwrap();
            },
            async {
                assert_eq!(server.next().await.unwrap().unwrap().len(), 0);
                assert!(server.get_mut().take_charge().busy());
                assert_eq!(server.next().await.unwrap().unwrap(), Message::text("y"));
                assert!(!server.get_mut().take_charge().busy());
            }
        );
    }
}
