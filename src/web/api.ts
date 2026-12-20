import type {
  BundleResponse,
  EffectiveConfig,
  MethodSource,
  PreviewResult,
  ViewModel,
  ViewSession,
} from '../core/types.js';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* non-json */
  }
  if (!res.ok) {
    const message = body && typeof body.message === 'string' ? body.message : `请求失败（HTTP ${res.status}）`;
    const err = new Error(message) as Error & { status?: number; code?: string; body?: any };
    err.status = res.status;
    err.code = body?.error;
    err.body = body;
    throw err;
  }
  return body as T;
}

export function getBundle(): Promise<BundleResponse> {
  return request<BundleResponse>('/api/bundle');
}

export function postView(session: ViewSession): Promise<ViewModel> {
  return request<ViewModel>('/api/view', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(session),
  });
}

export function postPreview(config: EffectiveConfig): Promise<{ preview: PreviewResult; configHash: string }> {
  return request<{ preview: PreviewResult; configHash: string }>('/api/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
}

export function getSource(nodeId: string): Promise<MethodSource> {
  return request<MethodSource>(`/api/source?nodeId=${encodeURIComponent(nodeId)}&side=head`);
}
