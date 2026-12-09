'use strict';

class RecorderDrive {
  constructor(config) {
    this.endpoint = config?.endpoint || '';
    this.enabled = Boolean(this.endpoint);
    this.ready = null;
    this.pending = new Map();
    this.cache = null;
    this.maxBytes = 128 * 1024 * 1024;
  }
  storageKey(session) {
    return `recorder-drive:${location.pathname}:${this.endpoint}:${session.id}`;
  }
  credentials(session) {
    try {
      const saved = JSON.parse(localStorage.getItem(this.storageKey(session)) || 'null');
      return saved?.speakerId === session.speakerId ? saved : null;
    } catch { return null; }
  }
  registered(session) { return Boolean(this.credentials(session)?.registered); }
  async connect() {
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(this.endpoint)) {
      throw new Error('Drive連携は未設定です。担当者に確認してください。');
    }
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const channel = crypto.randomUUID();
      const frame = document.createElement('iframe');
      frame.hidden = true; frame.title = '録音データ送信';
      frame.referrerPolicy = 'no-referrer';
      const listener = (event) => {
        if (!/^https:\/\/(?:script\.google\.com|(?:[a-z0-9-]+\.)?googleusercontent\.com)$/.test(event.origin)
          || event.data?.channel !== channel || event.data?.service !== 'recorder-drive-v1') return;
        if (event.data.kind === 'ready' && !this.peer) {
          this.peer = event.source; this.peerOrigin = event.origin; this.channel = channel;
          clearTimeout(timer); resolve();
        }
        if (event.source !== this.peer || event.origin !== this.peerOrigin) return;
        const waiting = this.pending.get(event.data.id);
        if (!waiting || event.data.kind !== 'result') return;
        this.pending.delete(event.data.id); clearTimeout(waiting.timer);
        const result = event.data.result;
        if (result?.ok) waiting.resolve(result.value);
        else {
          const error = new Error(result?.message || '送信に失敗しました。録音は端末に残っています。');
          error.code = result?.code; waiting.reject(error);
        }
      };
      const timer = setTimeout(() => {
        window.removeEventListener('message', listener); frame.remove(); this.ready = null;
        reject(new Error('Driveに接続できません。通信・ブラウザ設定を確認し、再試行してください。'));
      }, 30000);
      window.addEventListener('message', listener);
      frame.src = `${this.endpoint}?channel=${encodeURIComponent(channel)}`;
      document.body.append(frame);
    });
    return this.ready;
  }
  async rpc(method, payload) {
    await this.connect();
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error('通信がタイムアウトしました。再送しても同じZIPは重複保存されません。');
        error.code = 'RETRY'; reject(error);
      }, 75000);
      this.pending.set(id, { resolve, reject, timer });
      this.peer.postMessage({ service: 'recorder-drive-v1', channel: this.channel, id, method, payload }, this.peerOrigin);
    });
  }
  async retry(method, payload) {
    for (let attempt = 0; ; attempt++) {
      try { return await this.rpc(method, payload); }
      catch (error) {
        if (attempt >= 2 || !['RETRY', 'BUSY'].includes(error.code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
  }
  async reserve(session, code) {
    if (!code.trim()) throw new Error('収録コードを入力してください。');
    let credentials = this.credentials(session);
    if (!credentials) {
      credentials = { speakerId: session.speakerId, token: crypto.randomUUID() + crypto.randomUUID(), registered: false };
      // Store before sending so a lost acknowledgement can be retried with the same owner token.
      localStorage.setItem(this.storageKey(session), JSON.stringify(credentials));
    }
    const reply = await this.retry('reserve', { code, speakerId: session.speakerId, sessionId: session.id, token: credentials.token });
    credentials.registered = true;
    localStorage.setItem(this.storageKey(session), JSON.stringify(credentials));
    return reply;
  }
  async upload(blob, session, code, onProgress) {
    const credentials = this.credentials(session);
    if (!credentials?.registered) throw new Error('先に話者IDをクラウド登録してください。');
    if (!code.trim()) throw new Error('収録コードを入力してください。');
    if (blob.size > this.maxBytes) throw new Error('ZIPが128 MiBを超えています。採用テイクのみで送信するか、端末に保存して担当者へ渡してください。');
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const auth = { code, speakerId: session.speakerId, sessionId: session.id, token: credentials.token };
    let result = await this.retry('begin', { ...auth, size: blob.size, sha256 });
    if (!result.done && (!Number.isInteger(result.offset) || result.offset < 0 || result.offset > blob.size)) throw new Error('送信位置を確認できません。');
    while (!result.done) {
      const offset = result.offset;
      if (offset >= blob.size) throw new Error('保存完了を確認できません。再試行してください。');
      const chunk = blob.slice(offset, offset + 1024 * 1024);
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
        reader.onerror = () => reject(new Error('録音データを読み込めません。'));
        reader.readAsDataURL(chunk);
      });
      const next = await this.retry('chunk', { ...auth, uploadId: result.uploadId, offset, data: base64 });
      if (!next.done && (!Number.isInteger(next.offset) || next.offset <= offset || next.offset > blob.size)) {
        throw new Error('送信が進みませんでした。端末の録音は保持されています。');
      }
      result = next;
      onProgress(Math.round((result.done ? blob.size : result.offset) * 100 / blob.size));
    }
    if (!result.fileId || result.sha256 !== sha256 || result.size !== blob.size) throw new Error('Driveの保存結果を確認できません。');
    credentials.receipt = { fileId: result.fileId, filename: result.filename, sha256, size: blob.size, savedAt: result.savedAt };
    localStorage.setItem(this.storageKey(session), JSON.stringify(credentials));
    return credentials.receipt;
  }
}
