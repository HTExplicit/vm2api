use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use proxy_core::ProxyDialer;
use std::process::Stdio;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    task::JoinSet,
};
use tokio_tungstenite::{WebSocketStream, tungstenite::Message as CdpMessage};
type Cdp = WebSocketStream<TcpStream>;

async fn tunnel(mut incoming: TcpStream, dialer: Arc<ProxyDialer>) -> Result<()> {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() >= 8192 {
            return Err(FAILED);
        }
        let byte = timeout(Duration::from_secs(8), incoming.read_u8())
            .await
            .map_err(|_| FAILED)?
            .map_err(|_| FAILED)?;
        head.push(byte);
    }
    let raw = std::str::from_utf8(&head).map_err(|_| FAILED)?;
    let method = raw.lines().next().unwrap_or_default();
    let target = method
        .strip_prefix("CONNECT ")
        .and_then(|s| s.split_once(' '))
        .map(|(h, _)| h)
        .ok_or(FAILED)?;
    if !target.ends_with(":443") {
        return Err(FAILED);
    }
    let mut upstream = dialer.dial(target, None, None).await.map_err(|_| FAILED)?;
    incoming
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await
        .map_err(|_| FAILED)?;
    let _ = tokio::io::copy_bidirectional(&mut incoming, &mut upstream).await;
    Ok(())
}

async fn relay(proxy: &str, tasks: &mut JoinSet<()>) -> Result<String> {
    let dialer = Arc::new(
        ProxyDialer::new(proxy, Duration::from_secs(10), None, false)
            .map_err(|_| "invalid_proxy")?,
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|_| FAILED)?;
    let url = format!("http://{}", listener.local_addr().map_err(|_| FAILED)?);
    tasks.spawn(async move {
        let mut sockets = JoinSet::new();
        loop {
            tokio::select! {
                req=listener.accept(),if sockets.len()<128=>{
                    let Ok((conn,_))=req else{break};
                    let d=dialer.clone();
                    sockets.spawn(async move{let _=tunnel(conn,d).await;});
                }
                _=sockets.join_next(),if !sockets.is_empty()=>{}
            }
        }
    });
    Ok(url)
}

fn child(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(program);
    cmd.env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::null());
    cmd
}
async fn launch(ctx: &Context, tasks: &mut JoinSet<()>) -> Result<(Child, Child, Cdp)> {
    let (binary, dir) = runtime::paths(ctx)?;
    let proxy_arg = if ctx.proxy.is_empty() {
        "--no-proxy-server".to_owned()
    } else {
        format!("--proxy-server={}", relay(&ctx.proxy, tasks).await?)
    };
    let mut display = child("Xvfb")
        .args([
            "-displayfd",
            "1",
            "-screen",
            "0",
            "1440x960x24",
            "-nolisten",
            "tcp",
            "-noreset",
        ])
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| FAILED)?;
    let number = BufReader::new(display.stdout.take().ok_or(FAILED)?)
        .lines()
        .next_line()
        .await
        .map_err(|_| FAILED)?
        .ok_or(FAILED)?;
    let number = number.trim().parse::<u16>().map_err(|_| FAILED)?;
    let mut chrome = child(binary)
        .env("HOME", &dir)
        .env("DISPLAY", format!(":{number}"))
        .args([
            "--no-sandbox",
            "--no-first-run",
            "--no-default-browser-check",
            "--window-size=1440,960",
            "--remote-debugging-address=127.0.0.1",
            "--remote-debugging-port=0",
            "--use-gl=angle",
            "--use-angle=swiftshader",
            "--proxy-bypass-list=<-loopback>",
            "--lang=en-US",
        ])
        .arg(format!("--user-data-dir={}", dir.display()))
        .arg(format!(
            "--fingerprint-profile={}",
            dir.join("fingerprint.json").display()
        ))
        .arg(proxy_arg)
        .arg("about:blank")
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| FAILED)?;
    // Read the port from this process, never from a previous profile's stale DevToolsActivePort.
    let mut lines = BufReader::new(chrome.stderr.take().ok_or(FAILED)?).lines();
    let port = loop {
        let line = lines.next_line().await.map_err(|_| FAILED)?.ok_or(FAILED)?;
        if let Some(url) = line.strip_prefix("DevTools listening on ws://127.0.0.1:") {
            break url
                .split('/')
                .next()
                .ok_or(FAILED)?
                .parse::<u16>()
                .map_err(|_| FAILED)?;
        }
    };
    tasks.spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    let api = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| FAILED)?;
    let host = format!("127.0.0.1:{port}");
    let target: Value = api
        .put(format!("http://{host}/json/new?about:blank"))
        .send()
        .await
        .map_err(|_| FAILED)?
        .json()
        .await
        .map_err(|_| FAILED)?;
    let ws = target["webSocketDebuggerUrl"]
        .as_str()
        .filter(|url| url.starts_with(&format!("ws://{host}/devtools/page/")))
        .ok_or(FAILED)?;
    let stream = TcpStream::connect(&host).await.map_err(|_| FAILED)?;
    let (socket, _) = tokio_tungstenite::client_async(ws, stream)
        .await
        .map_err(|_| FAILED)?;
    Ok((display, chrome, socket))
}
async fn send(cdp: &mut Cdp, id: u64, method: &str, params: Value) -> Result<()> {
    let v = json!({"id":id,"method":method,"params":params});
    cdp.send(CdpMessage::text(v.to_string()))
        .await
        .map_err(|_| CLOSED)
}
async fn panel(client: &mut Option<WebSocket>, msg: Message) {
    if let Some(ws) = client
        && !matches!(
            timeout(Duration::from_secs(2), ws.send(msg)).await,
            Ok(Ok(()))
        )
    {
        *client = None;
    }
}
async fn notify(client: &mut Option<WebSocket>, value: Value) {
    panel(client, Message::Text(value.to_string().into())).await;
}
async fn input(cdp: &mut Cdp, id: u64, v: &Value, home: &str) -> Result<()> {
    let kind = v["type"].as_str().unwrap_or_default();
    match kind {
        "mouse_down" | "mouse_up" | "move" | "scroll" => {
            let ty = match kind {
                "mouse_down" => "mousePressed",
                "mouse_up" => "mouseReleased",
                "scroll" => "mouseWheel",
                _ => "mouseMoved",
            };
            let mut p = json!({"type":ty,"x":v["x"].as_f64().unwrap_or(600.).clamp(0.,1440.),"y":v["y"].as_f64().unwrap_or(400.).clamp(0.,900.)});
            if kind == "scroll" {
                p["deltaX"] = v["deltaX"].clone();
                p["deltaY"] = v["deltaY"].clone();
            } else if kind != "move" {
                p["button"] = v["button"].clone();
                p["clickCount"] = json!(1);
            }
            send(cdp, id, "Input.dispatchMouseEvent", p).await
        }
        "text" => send(cdp, id, "Input.insertText", json!({"text":v["text"]})).await,
        "key" => {
            let args = v["key"].as_str().unwrap_or_default();
            let key = args.rsplit('+').next().unwrap_or_default();
            let modifiers = args.split('+').fold(0, |m, k| {
                m | match k {
                    "Alt" => 1,
                    "Control" => 2,
                    "Meta" => 4,
                    "Shift" => 8,
                    _ => 0,
                }
            });
            let keycode = match key {
                "Enter" => 13,
                "Tab" => 9,
                "Escape" => 27,
                "Backspace" => 8,
                "Delete" => 46,
                "ArrowUp" => 38,
                "ArrowDown" => 40,
                "ArrowLeft" => 37,
                "ArrowRight" => 39,
                "Space" => 32,
                _ => key
                    .bytes()
                    .next()
                    .map(|b| b.to_ascii_uppercase())
                    .unwrap_or_default(),
            };
            for (index, ty) in ["keyDown", "keyUp"].iter().enumerate() {
                send(cdp,id+index as u64,"Input.dispatchKeyEvent",json!({"type":ty,"key":key,"modifiers":modifiers,"windowsVirtualKeyCode":keycode})).await?;
            }
            Ok(())
        }
        "navigate" | "return_to_authorization" => {
            let dest = if kind == "navigate" {
                v["url"].as_str().unwrap_or_default()
            } else {
                home
            };
            if url::Url::parse(dest).is_ok_and(|u| {
                u.scheme() == "https" && u.username().is_empty() && u.password().is_none()
            }) {
                send(cdp, id, "Page.navigate", json!({"url":dest})).await?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}
pub(super) async fn run(
    ctx: Context,
    mut attach: mpsc::Receiver<WebSocket>,
    mut stop: watch::Receiver<bool>,
    status: watch::Sender<Value>,
) -> Result<()> {
    let mut tasks = JoinSet::new();
    let (mut display, mut chrome, mut cdp) = tokio::select! {
        _=stop.changed()=>return Ok(()),
        result=timeout(Duration::from_secs(30),launch(&ctx,&mut tasks))=>result.map_err(|_|FAILED)??,
    };
    ctx.check()?;
    send(&mut cdp, 1, "Page.enable", json!({})).await?;
    send(
        &mut cdp,
        2,
        "Emulation.setDeviceMetricsOverride",
        json!({"width":1440,"height":900,"deviceScaleFactor":1,"mobile":false}),
    )
    .await?;
    send(&mut cdp, 3, "Network.enable", json!({})).await?;
    send(&mut cdp, 4, "Page.navigate", json!({"url":ctx.url})).await?;
    let mut tick = tokio::time::interval(Duration::from_millis(170));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut serial = 20u64;
    let mut pending = None;
    let mut frame = 0u64;
    let mut client: Option<WebSocket> = None;
    let mut submitted = false;
    let mut next_binding_check = tokio::time::Instant::now();
    let mut quality = "smooth";
    let mut activity = tokio::time::Instant::now();
    status.send_replace(json!({"type":"status","status":"ready","purpose":ctx.purpose}));
    loop {
        serial += 2;
        tokio::select! {
            _=stop.changed()=>break,
            _=chrome.wait()=>break,
            new=attach.recv()=>{
                let Some(ws)=new else{break};
                client=Some(ws);
                activity=tokio::time::Instant::now();
                let state=status.borrow().clone();
                notify(&mut client,state).await;
            }
            _=tick.tick()=>{
                if activity.elapsed()>Duration::from_secs(900){break}
                if tokio::time::Instant::now() >= next_binding_check {
                    if ctx.check().is_err(){break}
                    next_binding_check=tokio::time::Instant::now()+Duration::from_secs(2);
                }
                if client.is_some() && pending.is_none(){
                    send(&mut cdp,serial,"Page.captureScreenshot",json!({"format":"jpeg","quality":if quality=="smooth"{55}else{90},"fromSurface":true})).await?;
                    pending=Some(serial);
                }
            }
            message=async{client.as_mut().expect("connected").recv().await},if client.is_some()=>{
                match message{
                    Some(Ok(Message::Text(text)))=>{
                        if let Ok(v)=serde_json::from_str::<Value>(&text){
                            activity=tokio::time::Instant::now();
                            if v["type"]=="quality"{quality=if v["mode"]=="native"{"native"}else{"smooth"};}
                            if v["type"]=="continue" && ctx.purpose=="platform" {
                                ctx.check()?;
                                let linked=super::super::platform::has_binding(&ctx.cp,&ctx.id,ctx.account.as_deref()).await;
                                if linked {
                                    let update=json!({"type":"status","status":"api_ready","purpose":"platform"});
                                    status.send_replace(update.clone());
                                    notify(&mut client,update).await;
                                } else {
                                    send(&mut cdp,serial,"Page.navigate",json!({"url":"https://platform.openai.com/api-keys"})).await?;
                                    notify(&mut client,json!({"type":"status","status":"ready","message":"请在 Platform 创建或选择密钥，然后在账号详情中绑定。"})).await;
                                }
                            } else {input(&mut cdp,serial,&v,&ctx.url).await?;}
                            if v["seq"].is_number(){notify(&mut client,json!({"type":"input_ack","seq":v["seq"]})).await;}
                        }
                    }
                    None|Some(Err(_))|Some(Ok(Message::Close(_)))=>client=None,
                    _=>{}
                }
            }
            msg=cdp.next()=>{
                let text=match msg{Some(Ok(CdpMessage::Text(t)))=>t,None|Some(Err(_))=>break,_=>continue};
                let Ok(v)=serde_json::from_str::<Value>(&text) else{continue};
                if pending.is_some() && v["id"].as_u64()==pending{
                    pending=None;
                    if let Some(jpeg)=v["result"]["data"].as_str().and_then(|s|STANDARD.decode(s).ok()){
                        frame+=1;
                        notify(&mut client,json!({"type":"frame","seq":frame,"mime":"image/jpeg","width":1440,"height":900,"imageWidth":1440,"imageHeight":900,"quality":quality})).await;
                        panel(&mut client,Message::Binary(jpeg.into())).await;
                    }
                }
                if v["method"]=="Network.requestWillBeSent" && v["params"]["type"]=="Document" && !submitted {
                    let raw=v["params"]["request"]["url"].as_str().unwrap_or_default();
                    if ctx.purpose!="platform" && (raw.starts_with("http://127.0.0.1:1455/auth/callback?") || raw.starts_with("http://localhost:1455/auth/callback?")){
                        submitted=true;
                        let update=match ctx.callback(raw).await{
                            Ok(v)=>v,
                            Err(code)=>json!({"type":"status","status":"error","error":code,"message":"授权回调未完成，请重新打开授权窗口。"})
                        };
                        status.send_replace(update.clone());notify(&mut client,update).await;
                    }else if let Ok(mut url)=url::Url::parse(raw) && url.scheme()=="https"{
                        url.set_query(None);url.set_fragment(None);
                        notify(&mut client,json!({"type":"navigation","url":url.as_str(),"canReturnToAuthorization":ctx.purpose!="platform","loading":false})).await;
                    }
                }
            }
        }
    }
    let _ = send(&mut cdp, serial + 1, "Browser.close", json!({})).await;
    if timeout(Duration::from_secs(5), chrome.wait())
        .await
        .is_err()
    {
        let _ = chrome.kill().await;
    }
    let _ = display.kill().await;
    notify(&mut client, json!({"type":"status","status":"closed"})).await;
    Ok(())
}
