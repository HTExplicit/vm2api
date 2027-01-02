import type { FailureDiagnostics } from './panel-usage-logs'

export type RequestLogLiveMeta = {
  phase?: string
  attempt_count?: number
  started_at?: number
  ttft_ms?: number | null
  vm_id?: string | null
  account_id?: string | null
  active_provider?: string | null
}

export type RequestLogItem = {
  request_id?: string
  id?: string
  ts?: string
  created_at?: string
  status?: number | string
  in_flight?: boolean
  _live?: RequestLogLiveMeta | null
  model?: string
  requested_model?: string
  upstream_model?: string
  /** 新记录的实际发送模型；历史未记录时为 null。 */
  sent_model?: string | null
  /** 原始上游响应声明的模型；未返回或历史未记录时为 null。 */
  upstream_response_model?: string | null
  /** 旧 requested_model / upstream_model 比较结果，保留历史口径。 */
  model_mismatch?: number | boolean | null
  input_tokens?: number
  output_tokens?: number
  cache_read_tokens?: number
  cache_creation_tokens?: number | null
  first_token_ms?: number
  first_byte_ms?: number | null
  generation_ms?: number | null
  stop_reason?: string
  error_class?: string
  error_label?: string
  error_owner?: ErrorOwner
  error_code?: string
  error_message?: string
  failure_diagnostics?: FailureDiagnostics | null
  upstream_type?: string | null
  error_details?: Record<string, string | number | boolean> | null
  vm_id?: string
  duration_ms?: number
  attempt_count?: number
  account_id?: string
  source_account_id?: string | null
  source_vm_id?: string | null
  source_email?: string | null
  upstream_status?: number | string
  protocol?: string
  stream?: boolean | number
  total_cost?: number
  actual_cost?: number
  rate_multiplier?: number
  // SECURITY: unmasked attacker-controlled key; must pass maskPresentedKey(), never render in title/copy/console/toast.
  api_key_presented?: string | null
  ip?: string
  response?: DebugResponseCapture | null
  outbound_headers?: Record<string, unknown> | null
  outbound_headers_source?: 'cli_final' | 'unavailable' | null
  worker_envelope_headers?: Record<string, unknown> | null
  _truncated?: boolean
  _original_bytes?: number
  _max_bytes?: number
  preview?: string
  [key: string]: unknown
}

export type DebugResponseCapture = {
  status: number | null
  headers: Record<string, unknown> | null
  body: unknown
  bytes: number
  truncated: boolean
}

export type RequestAttempt = {
  id?: number
  request_id?: string
  attempt_no?: number
  vm_id?: string | null
  account_id?: string | null
  source_account_id?: string | null
  source_vm_id?: string | null
  source_email?: string | null
  model?: string | null
  selection_reason?: string | null
  started_at?: string
  completed_at?: string | null
  upstream_status?: number | string | null
  error_scope?: string | null
  error_code?: string | null
  error_message?: string | null
  upstream_type?: string | null
  error_details?: Record<string, string | number | boolean> | null
  action?: string | null
  cooldown_until?: number | null
  downstream_committed?: boolean
  status?: number | string | null
  terminal_state?: string | null
  usage?: Record<string, unknown> | null
  hop_request_id?: string | null
  provider_run_id?: string | null
  provider_turn_id?: string | null
  provider_attempt_id?: number | null
  provider_request_id?: string | null
  wait_ms?: number | null
  queue_wait_ms?: number | null
  scheduling_ms?: number | null
  ttft_ms?: number | null
  latency_ms?: number | null
  [key: string]: unknown
}

/** `GET /request-logs` normal 模式响应。debug 模式不返回 total/limit/offset。 */
export type RequestLogsResponse = {
  mode?: 'normal' | 'debug'
  items?: RequestLogItem[]
  /**
   * 无 error_class 时是筛选后全表 COUNT(*)，分页可信；
   * 有 error_class 时只是「最近 scan 行内命中数」，会低估。
   */
  total?: number
  /** 钳制**前**的回声值，判断实际条数请用 items.length。 */
  limit?: number
  offset?: number
  config?: { muted_error_classes?: string[]; mode?: string }
}

export type ErrorOwner = 'client' | 'provider' | 'platform' | null

export type ErrorClassBucket = {
  id: string
  label: string
  owner: ErrorOwner
  count: number
}

export type ErrorCodeBucket = {
  error_class: string
  error_label: string
  error_owner: ErrorOwner
  error_code: string
  count: number
  last_ts?: string | null
  last_message?: string | null
  last_status?: number | null
  last_model?: string | null
  last_vm_id?: string | null
  last_vm_code?: string | null
  last_display_vm_code?: string | null
  top_vms?: Array<{
    vm_id: string
    vm_code?: string | null
    count: number
  }>
}

export type IngressHit = {
  api_key_presented: string
  ip: string
  count: number
  last_ts?: string | null
  error_code?: string | null
}

export type ErrorCollection = {
  total?: number
  by_class?: ErrorClassBucket[]
  by_code?: ErrorCodeBucket[]
  recent?: RequestLogItem[]
  ingress_hits?: IngressHit[]
}

export type RequestLogDetailPayload = {
  item?: RequestLogItem
}
