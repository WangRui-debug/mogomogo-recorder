/* PCM recording stays local until the operator explicitly sends a ZIP to Drive. */
'use strict';

const STORAGE_PREFIX = `mogomogo-public:${location.pathname.replace(/index\.html$/, '')}:`;
const $ = (id) => document.getElementById(id);
const state = {
  db: null, script: null, latestScript: null, scripts: [], session: null, sessions: [], takes: [], index: 0, mode: 'H',
  viewTake: null, busy: false, phase: 'idle', purpose: null, capture: null,
  stream: null, context: null, node: null, analyser: null, source: null, mute: null,
  chunks: [], started: 0, autoStop: null, stopResolve: null, reviewURL: null,
  practiceURL: null, micSettings: null, tabBlocked: false, unsaved: null, attempt: 0,
};
const sentenceCount = () => state.script?.sentences.length || 0;
const drive = new RecorderDrive(window.RECORDER_DRIVE_CONFIG);
function updateDriveControls() {
  const registered = drive.registered(state.session);
  $('drive-code').disabled = locked() || !drive.enabled;
  $('drive-register').disabled = locked() || !drive.enabled || registered;
  $('drive-status').textContent = !drive.enabled ? 'Drive連携：管理者の設定待ち'
    : registered ? `クラウド登録済み：${state.session.speakerId}` : 'クラウド未登録';
  const receipt = drive.credentials(state.session)?.receipt;
  $('drive-receipt').textContent = receipt ? `前回の送信完了：${new Date(receipt.savedAt).toLocaleString('ja-JP')}` : '';
  $('speaker-id').disabled ||= registered;
  $('record-button').disabled ||= drive.enabled && !registered;
  $('confirm-drive').hidden = !drive.enabled;
  $('confirm-drive').disabled = locked() || !registered;
}
async function registerDriveSpeaker() {
  await drive.reserve(state.session, $('drive-code').value.trim());
  toast('話者IDをクラウド登録しました。録音を開始できます。');
}
async function sendDriveZip(blob, count) {
  $('export-status').textContent = 'Driveへ送信中… 0%';
  const receipt = await drive.upload(blob, state.session, $('drive-code').value.trim(), (percent) => {
    $('export-status').textContent = `Driveへ送信中… ${percent}%`;
  });
  $('export-status').textContent = `Drive保存完了：${receipt.filename}（${count}テイク）`;
  toast('Driveへの保存が完了しました。');
}
const recordingCount = () => sentenceCount() * 2;
const matchesScript = (script, hash) => script && (script.script_sha256 === hash || script.compatible_script_sha256?.includes(hash));
function sessionScript(session) {
  return [session.scriptSnapshot, ...state.scripts].find((script) => matchesScript(script, session.scriptSha256));
}
const positionKey = () => `${state.mode}${state.script.sentences[state.index].id}`;
const isRecording = () => state.phase !== 'idle';
const locked = () => isRecording() || state.busy || state.tabBlocked;
const icons = () => window.lucide.createIcons();
const RATING_SCALE = {
  version: 'operator-mumbling-v1',
  source: 'operator',
  type: 'ordinal_subjective',
  levels: { 1: 'ほぼ明瞭', 2: '少し不明瞭', 3: '中程度に不明瞭', 4: 'かなり不明瞭', 5: '非常に不明瞭' },
};
function assessmentFor(take) {
  const a = take?.assessment;
  return a && a.source === 'operator' && a.scaleVersion === RATING_SCALE.version
    && Number.isInteger(a.level) && a.level >= 1 && a.level <= 5
    && a.raterId && a.ratedAt && a.samples === take.samples
    && a.tailTrimSeconds === (take.tailTrimSeconds || 0) ? a : null;
}
function ratingDirty() {
  const take = chosenTake();
  if (!take) return false;
  const a = assessmentFor(take);
  const level = $('rating').value;
  return level !== String(a?.level ?? '') || Boolean(level && $('rater-id').value.trim() !== (a?.raterId || ''));
}
function confirmRatingDiscard() {
  return !ratingDirty() || confirm('未保存の担当者評価があります。変更を破棄して移動しますか？');
}
function ratingFields(take) {
  const a = assessmentFor(take);
  return [a?.level ?? '', a?.source ?? '', a?.raterId ?? '', a?.ratedAt ?? '', a?.scaleVersion ?? '', a ? 'rated' : 'unrated'];
}
function renderAssessment() {
  const take = chosenTake(), a = assessmentFor(take);
  $('rating').value = a?.level ?? '';
  $('rater-id').value = a?.raterId || state.session.raterId || '';
  $('legacy-rating').hidden = take?.rating == null;
  $('legacy-rating').textContent = take?.rating == null ? '' : `旧自己評価：${take.rating}（担当者ラベルとは別に保持）`;
  $('rating-status').textContent = a
    ? `評価済み：${a.level} / 5 · ${a.raterId} · ${new Date(a.ratedAt).toLocaleString('ja-JP')}`
    : '担当者評価：未評価';
}
async function saveAssessment() {
  const take = chosenTake();
  if (!take || state.unsaved) return;
  const raterId = $('rater-id').value.trim(), value = $('rating').value;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(raterId)) throw new Error('担当者IDは半角英数字・ハイフン・アンダースコア（1〜32文字）で入力してください。');
  const level = value === '' ? null : Number(value);
  if (level !== null && (!Number.isInteger(level) || level < 1 || level > 5)) throw new Error('評価は1〜5で選択してください。');
  const ratedAt = new Date().toISOString();
  const entry = { level, raterId, ratedAt, source: 'operator', scaleVersion: RATING_SCALE.version,
    samples: take.samples, tailTrimSeconds: take.tailTrimSeconds || 0, action: level === null ? 'clear' : 'rate' };
  const updated = { ...take, assessment: level === null ? null : entry,
    assessmentHistory: [...(take.assessmentHistory || []), entry] };
  const session = { ...state.session, raterId };
  // Persist the label and the operator default atomically; failed saves leave memory unchanged.
  await new Promise((resolve, reject) => {
    const tx = state.db.transaction(['takes', 'sessions'], 'readwrite');
    tx.objectStore('takes').put(updated); tx.objectStore('sessions').put(session);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('評価を保存できませんでした。'));
    tx.onerror = () => {};
  });
  state.session = session;
  state.takes[state.takes.findIndex((item) => item.id === take.id)] = updated;
  error(''); renderAssessment(); renderLibrary();
  toast(level === null ? '担当者評価を未評価に戻しました。' : '担当者評価を保存しました。');
}
const notes = {
  '06': '木槌：きづち', '08': 'ナミ：人名（なみ）／みなも：そのまま読んでください。',
  '09': '銘柄：めいがら／納めた：おさめた',
  '10': '東寺：とうじ／五大明王：ごだいみょうおう／明王：みょうおう',
  '11': '風：ふう',
};

function error(message) {
  $('error-banner').textContent = message;
  $('error-banner').hidden = !message;
}
let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4500);
}
function report(cause) {
  console.error(cause);
  const explanations = {
    NotAllowedError: 'マイクの使用が許可されていません。ブラウザのサイト設定を確認してください。',
    NotFoundError: 'マイクが見つかりません。接続を確認してください。',
    NotReadableError: 'マイクを開始できません。他のアプリの使用状況を確認してください。',
    QuotaExceededError: 'ブラウザの保存容量が不足しています。録音データをダウンロードしてください。',
  };
  error(explanations[cause.name] || `処理できませんでした：${cause.message || cause}`);
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(STORAGE_PREFIX + 'recordings-v1', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('sessions', { keyPath: 'id' });
      const takes = request.result.createObjectStore('takes', { keyPath: 'id' });
      takes.createIndex('sessionId', 'sessionId');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function getAll(storeName, sessionId) {
  return new Promise((resolve, reject) => {
    const transaction = state.db.transaction(storeName);
    const store = transaction.objectStore(storeName);
    const request = sessionId ? store.index('sessionId').getAll(sessionId) : store.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function put(storeName, data) {
  return new Promise((resolve, reject) => {
    const transaction = state.db.transaction(storeName, 'readwrite');
    transaction.objectStore(storeName).put(data);
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error || new Error('保存が中断されました。'));
    transaction.onerror = () => {};
  });
}
async function saveSession() {
  state.session.position = { index: state.index, mode: state.mode };
  await put('sessions', state.session);
  localStorage.setItem(STORAGE_PREFIX + 'current-session', state.session.id);
}
async function refreshSessions() {
  state.sessions = (await getAll('sessions')).sort((a, b) => b.created.localeCompare(a.created));
  $('session-select').replaceChildren(...state.sessions.map((session) => {
    const label = `${session.speakerId} · ${sessionScript(session)?.sentences.length || '?'}文 · ${new Date(session.created).toLocaleString('ja-JP', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })} · ${session.id.slice(0, 4)}`;
    return new Option(label, session.id);
  }));
  $('session-select').value = state.session.id;
}
async function newSession() {
  if (state.session && !confirmRatingDiscard()) return;
  state.script = state.latestScript;
  const used = new Set(state.sessions.map((session) => session.speakerId));
  let number = 1;
  while (used.has(`spk${String(number).padStart(3, '0')}`)) number++;
  state.session = {
    id: crypto.randomUUID(), speakerId: `spk${String(number).padStart(3, '0')}`,
    created: new Date().toISOString(), scriptSha256: state.script.script_sha256,
    scriptSnapshot: structuredClone(state.script),
    selected: {}, position: { index: 0, mode: 'H' },
  };
  state.index = 0; state.mode = 'H'; state.takes = []; state.viewTake = null;
  await saveSession();
  await refreshSessions();
  render();
}
async function selectSession(id) {
  if (state.session && !confirmRatingDiscard()) { $('session-select').value = state.session.id; return; }
  state.sessions = await getAll('sessions');
  const selected = state.sessions.find((session) => session.id === id);
  if (!selected) throw new Error('セッションが見つかりません。');
  const script = sessionScript(selected);
  if (!script) throw new Error('このセッションの原稿を読み込めません。担当者に確認してください。');
  state.session = selected;
  state.script = script;
  state.index = state.session.position.index;
  state.mode = state.session.position.mode;
  state.takes = await getAll('takes', id);
  state.viewTake = null;
  localStorage.setItem(STORAGE_PREFIX + 'current-session', id);
  render();
}

function rubyText(annotated) {
  const fragment = document.createDocumentFragment();
  const pattern = /([一-龯々〆ヵヶ]+)\(([^)]+)\)/g;
  // Keep each number/letter group intact when the recording script wraps.
  const appendPlain = (text) => {
    let offset = 0;
    for (const match of text.matchAll(/[0-9０-９A-Za-zＡ-Ｚａ-ｚ]+/g)) {
      fragment.append(document.createTextNode(text.slice(offset, match.index)));
      const token = document.createElement('span');
      token.className = 'script-token'; token.textContent = match[0];
      fragment.append(token); offset = match.index + match[0].length;
    }
    fragment.append(document.createTextNode(text.slice(offset)));
  };
  let position = 0;
  for (const match of annotated.matchAll(pattern)) {
    appendPlain(annotated.slice(position, match.index));
    const ruby = document.createElement('ruby');
    ruby.append(document.createTextNode(match[1]));
    const rt = document.createElement('rt');
    rt.textContent = match[2]; ruby.append(rt); fragment.append(ruby);
    position = match.index + match[0].length;
  }
  appendPlain(annotated.slice(position));
  return fragment;
}
function currentTakes() {
  return state.takes.filter((take) => take.condition === state.mode && take.sentenceId === state.script.sentences[state.index].id)
    .sort((a, b) => a.number - b.number);
}
function chosenTake() {
  const takes = currentTakes();
  return takes.find((take) => take.id === state.viewTake)
    || takes.find((take) => take.id === state.session.selected[positionKey()]) || takes.at(-1);
}
function render() {
  const sentence = state.script.sentences[state.index];
  $('speaker-id').value = state.session.speakerId;
  $('sentence-count').textContent = `原稿 ${sentence.id} / ${sentenceCount()}`;
  $('position-status').textContent = `${state.mode} · ${sentence.id} / ${sentenceCount()}`;
  $('mode-h').setAttribute('aria-pressed', String(state.mode === 'H'));
  $('mode-m').setAttribute('aria-pressed', String(state.mode === 'M'));
  $('mode-instruction').textContent = state.mode === 'H'
    ? '普段の会話のように、相手に伝わるようにはっきり読んでください。'
    : $('mumbling-guide').textContent;
  $('condition-label').textContent = state.mode === 'H' ? 'ハキハキ発話' : 'もごもご発話';
  $('condition-label').classList.toggle('m', state.mode === 'M');
  $('sentence-text').replaceChildren(rubyText(sentence.annotated));
  $('pronunciation-note').textContent = notes[sentence.id] || (state.index >= 15 ? '数字・英字は、HとMで同じ読み方にそろえてください。' : 'ふりがなは読み方の補助です。二重に読まないでください。');
  const count = Object.keys(state.session.selected).length;
  $('progress-text').textContent = `${count} / ${recordingCount()}`;
  $('progress').max = recordingCount();
  $('progress').value = count;
  $('script-summary').textContent = `通常発話・もごもご発話 / ${sentenceCount()}文`;
  document.querySelectorAll('[data-script-count]').forEach((item) => { item.textContent = sentenceCount(); });
  $('sentence-list').replaceChildren(...state.script.sentences.map((item, index) => {
    const button = document.createElement('button');
    button.className = `sentence-item${index === state.index ? ' active' : ''}`;
    button.title = item.text;
    button.setAttribute('aria-label', `${item.id} ${item.text}`);
    if (index === state.index) button.setAttribute('aria-current', 'step');
    const number = document.createElement('span'); number.className = 'number'; number.textContent = item.id;
    const excerpt = document.createElement('span'); excerpt.className = 'excerpt'; excerpt.textContent = item.text;
    const dots = document.createElement('span'); dots.className = 'completion-dots';
    for (const condition of ['H', 'M']) {
      const dot = document.createElement('span');
      const done = Boolean(state.session.selected[condition + item.id]);
      dot.className = `completion-dot ${condition.toLowerCase()}${done ? ' done' : ''}`;
      dot.title = `${condition}: ${done ? '採用済み' : '未採用'}`;
      dots.append(dot);
    }
    button.append(number, excerpt, dots);
    button.addEventListener('click', () => action(() => moveTo(index, state.mode)));
    return button;
  }));
  renderReview(); renderLibrary(); updateControls();
}
function renderReview() {
  $('take-audio').pause();
  if (state.reviewURL) URL.revokeObjectURL(state.reviewURL);
  state.reviewURL = null;
  const takes = currentTakes(); const take = chosenTake();
  $('empty-take').hidden = Boolean(take); $('review-content').hidden = !take;
  $('take-status').textContent = take ? `${takes.length} テイク` : '未録音';
  if (!take) { $('take-audio').removeAttribute('src'); renderAssessment(); return; }
  state.viewTake = take.id;
  $('take-select').replaceChildren(...takes.map((item) => new Option(
    `テイク ${item.number} · ${item.duration.toFixed(1)}秒${state.session.selected[positionKey()] === item.id ? ' · 採用' : ''}${state.unsaved?.id === item.id ? ' · 未保存' : ''}`, item.id)));
  $('take-select').value = take.id;
  state.reviewURL = URL.createObjectURL(take.blob); $('take-audio').src = state.reviewURL;
  $('trim-take-toggle').checked = Boolean(take.tailTrimSeconds);
  $('trim-status').textContent = take.tailTrimSeconds
    ? '末尾0.3秒を除外 · 原音を保持'
    : (take.originalWave?.duration || take.duration) < 1 ? '1秒未満の録音は自動で切りません。' : '原音（末尾処理なし）';
  renderAssessment(); $('take-note').value = take.note;
  const warnings = [];
  if (take.duration < 1) warnings.push('録音が短いため、内容を確認してください');
  if (take.rmsDb < -45) warnings.push('入力が小さいため、マイク位置を確認してください');
  if (take.clippedSamples > 0) warnings.push('ピーク付近の音があります。音割れがないか確認してください');
  $('quality-status').classList.toggle('warning', warnings.length > 0);
  $('quality-status').textContent = warnings.length ? warnings.join('。') : `${(take.sampleRate / 1000).toFixed(1)} kHz · WAV / 16-bit / mono · 内容を回聴してください`;
}
function renderLibrary() {
  $('library-title').textContent = `${state.session.speakerId} の録音`;
  $('library-count').textContent = `${state.takes.length}テイク`;
  $('recording-list').replaceChildren(...state.script.sentences.map((sentence, index) => {
    const row = document.createElement('div'); row.className = 'recording-row';
    const label = document.createElement('span');
    label.className = 'recording-label'; label.textContent = `${sentence.id}  ${sentence.text}`; label.title = sentence.text;
    row.append(label);
    for (const mode of ['H', 'M']) {
      const takes = state.takes.filter((take) => take.sentenceId === sentence.id && take.condition === mode);
      const selected = takes.find((take) => take.id === state.session.selected[mode + sentence.id]);
      const take = selected || takes.sort((a, b) => a.number - b.number).at(-1);
      const button = document.createElement('button'); button.className = 'library-play icon-button';
      button.dataset.available = String(Boolean(take));
      button.dataset.key = mode + sentence.id;
      button.title = `${sentence.id} ${mode} · ${take ? (selected ? '採用テイクを再生' : '最新の未採用テイクを再生') : '未録音'}`;
      if (take) button.title += assessmentFor(take) ? ` · 担当者評価 ${assessmentFor(take).level}/5` : ' · 未評価';
      button.setAttribute('aria-label', button.title);
      button.classList.toggle('complete', Boolean(selected));
      const icon = document.createElement('i'); icon.dataset.lucide = take ? 'play' : 'minus';
      const condition = document.createElement('span'); condition.textContent = mode;
      button.append(icon, condition);
      button.onclick = () => action(async () => {
        if (!take || state.unsaved) return;
        if (await moveTo(index, mode) === false) return;
        state.viewTake = take.id; renderReview();
        try { await $('take-audio').play(); }
        catch (cause) { if (cause.name !== 'AbortError') throw cause; }
      });
      row.append(button);
    }
    return row;
  }));
  icons();
}
async function deleteTake() {
  const take = chosenTake();
  if (!take || !confirm(`${filename(take)} を削除しますか？元に戻せません。${state.session.selected[positionKey()] === take.id ? '採用も解除されます。' : ''}`)) return;
  const session = structuredClone(state.session);
  for (const [key, id] of Object.entries(session.selected)) {
    if (id === take.id) delete session.selected[key];
  }
  // Delete audio and its selection together so exports cannot reference a missing take.
  if (state.unsaved?.id !== take.id) {
    await new Promise((resolve, reject) => {
      const transaction = state.db.transaction(['takes', 'sessions'], 'readwrite');
      transaction.objectStore('takes').delete(take.id);
      transaction.objectStore('sessions').put(session);
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error || new Error('削除できませんでした。'));
      transaction.onerror = () => {};
    });
  }
  state.session = session;
  state.takes = state.takes.filter((item) => item.id !== take.id);
  if (state.unsaved?.id === take.id) { state.unsaved = null; error(''); }
  state.viewTake = null; render();
  toast('テイクを削除しました。');
}
function showExport() {
  const count = Object.keys(state.session.selected).length;
  $('export-summary').textContent = `${state.session.speakerId} · 採用済み ${count} / ${recordingCount()} 発話 · 録音 ${state.takes.length}テイク。${count < recordingCount() ? '未完了の状態でも保存できます。' : ''}`;
  $('export-status').textContent = '';
  const unrated = state.takes.filter((take) => Object.values(state.session.selected).includes(take.id) && !assessmentFor(take)).length;
  if (unrated) $('export-summary').textContent += ` 採用済みのうち${unrated}件は担当者未評価です（ラベルは空欄）。`;
  if (!$('export-dialog').open) $('export-dialog').showModal();
}
function updateControls() {
  const lock = locked();
  for (const id of ['new-session', 'session-select', 'speaker-id', 'mode-h', 'mode-m', 'previous', 'next', 'take-select', 'rating', 'take-note', 'accept-next', 'enable-microphone', 'microphone-select', 'practice-button', 'export-button', 'help-button', 'download-take', 'delete-take', 'countdown-toggle', 'trim-stop-toggle', 'trim-take-toggle', 'download-original']) $(id).disabled = lock;
  document.querySelectorAll('.sentence-item').forEach((button) => { button.disabled = lock; });
  document.querySelectorAll('.library-play').forEach((button) => { button.disabled = lock || Boolean(state.unsaved) || button.dataset.available !== 'true'; });
  $('delete-take').disabled = lock || !chosenTake();
  const review = chosenTake();
  $('trim-take-toggle').disabled = lock || Boolean(state.unsaved) || !review || (review.originalWave?.duration || review.duration) < 1;
  $('download-original').disabled = lock || !review?.originalWave;
  $('speaker-id').disabled = lock || (state.takes.length > 0 && !drive.enabled);
  if (state.unsaved) {
    for (const id of ['new-session', 'session-select', 'mode-h', 'mode-m', 'previous', 'next', 'take-select']) $(id).disabled = true;
    document.querySelectorAll('.sentence-item').forEach((button) => { button.disabled = true; });
  }
  $('rating').disabled = lock || !review || Boolean(state.unsaved);
  $('rater-id').disabled = lock || !review || Boolean(state.unsaved);
  $('save-rating').disabled = lock || !review || Boolean(state.unsaved);
  $('accept-next').disabled = lock || Boolean(state.unsaved) || !assessmentFor(review) || ratingDirty();
  $('accept-next').title = assessmentFor(review) && !ratingDirty() ? '採用して次へ' : '担当者評価を保存してください';
  $('record-button').disabled = lock || !state.stream || Boolean(state.unsaved);
  $('practice-start').disabled = lock;
  $('record-button').hidden = isRecording() && state.purpose === 'take';
  $('stop-button').hidden = !isRecording() || state.purpose !== 'take';
  $('stop-button').disabled = state.phase === 'saving';
  $('practice-start').hidden = isRecording() && state.purpose === 'practice';
  $('practice-stop').hidden = !isRecording() || state.purpose !== 'practice';
  $('practice-stop').disabled = state.phase === 'saving';
  $('previous').disabled ||= state.index === 0 && state.mode === 'H';
  $('next').disabled ||= state.index === sentenceCount() - 1 && state.mode === 'M';
  document.body.classList.toggle('recording', state.phase === 'recording');
  updateDriveControls();
}
async function action(operation) {
  if (locked()) return;
  state.busy = true; updateControls();
  try { await operation(); } catch (cause) { report(cause); }
  finally { state.busy = false; updateControls(); }
}
async function moveTo(index, mode) {
  if (!confirmRatingDiscard()) return false;
  state.index = index; state.mode = mode; state.viewTake = null;
  await saveSession(); render();
}
async function step(direction) {
  const position = Math.max(0, Math.min(recordingCount() - 1, state.index * 2 + (state.mode === 'M' ? 1 : 0) + direction));
  await moveTo(Math.floor(position / 2), position % 2 ? 'M' : 'H');
}

async function enumerateMicrophones() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const active = state.micSettings?.deviceId || $('microphone-select').value;
  $('microphone-select').replaceChildren(new Option('既定のマイク', ''), ...devices
    .filter((device) => device.kind === 'audioinput')
    .map((device, index) => new Option(device.label || `マイク ${index + 1}`, device.deviceId)));
  $('microphone-select').value = active;
}
async function disconnectMicrophone() {
  state.stream?.getTracks().forEach((track) => track.stop());
  if (state.context) await state.context.close();
  state.stream = null; state.context = null; state.analyser = null;
  state.node = null; state.source = null; state.mute = null;
  $('mic-status').textContent = '未接続';
  $('enable-microphone').querySelector('span').textContent = '接続する';
  updateControls();
}
async function connectMicrophone() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('マイクには localhost または HTTPS が必要です。録音端末で localhost のURLを開いてください。');
  }
  if (state.context) await disconnectMicrophone();
  const deviceId = $('microphone-select').value;
  const constraints = { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  if (deviceId) constraints.deviceId = { exact: deviceId };
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
    state.micSettings = state.stream.getAudioTracks()[0].getSettings();
    state.context = new AudioContext();
    await state.context.audioWorklet.addModule('recorder-worklet.js');
    state.node = new AudioWorkletNode(state.context, 'pcm-recorder');
    state.node.port.onmessage = ({ data }) => {
      if (data.type === 'chunk') state.chunks.push(data.samples);
      if (data.type === 'stopped' && state.stopResolve) {
        const resolve = state.stopResolve; state.stopResolve = null; resolve();
      }
    };
    state.source = state.context.createMediaStreamSource(state.stream);
    state.analyser = state.context.createAnalyser(); state.analyser.fftSize = 2048;
    state.analyser.smoothingTimeConstant = 0.25;
    state.mute = state.context.createGain(); state.mute.gain.value = 0;
    state.source.connect(state.analyser); state.source.connect(state.node);
    state.node.connect(state.mute); state.mute.connect(state.context.destination);
    await state.context.resume();
    state.stream.getAudioTracks()[0].addEventListener('ended', () => {
      if (isRecording()) stopRecording().finally(() => disconnectMicrophone());
      else disconnectMicrophone();
      error('マイクの接続が切れました。録音内容を確認し、再接続してください。');
    });
    await enumerateMicrophones();
    const processing = ['echoCancellation', 'noiseSuppression', 'autoGainControl'].filter((key) => state.micSettings[key] === true);
    $('mic-status').textContent = `${state.context.sampleRate / 1000} kHz / mono${processing.length ? ' · 自動処理あり' : ''}`;
    $('enable-microphone').querySelector('span').textContent = '切断する';
    error(''); updateControls();
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  } catch (cause) { await disconnectMicrophone(); throw cause; }
}
function pausePlayers() { document.querySelectorAll('audio').forEach((audio) => audio.pause()); }
async function startRecording(purpose) {
  if (locked() || state.unsaved) return;
  if (purpose === 'take' && drive.enabled && !drive.registered(state.session)) {
    error('先に話者IDをクラウド登録してください。'); return;
  }
  if (!confirmRatingDiscard()) return;
  renderAssessment();
  if (!/^[A-Za-z0-9_-]{1,32}$/.test($('speaker-id').value)) {
    error('話者IDは半角英数字・ハイフン・アンダースコアで入力してください。'); return;
  }
  const attempt = ++state.attempt;
  state.purpose = purpose; state.phase = 'countdown'; updateControls();
  try {
    if (!state.stream) await connectMicrophone();
    if (attempt !== state.attempt) return;
    if (purpose === 'take') await saveSession();
    pausePlayers(); error('');
    state.capture = { sentence: { ...state.script.sentences[state.index] }, condition: state.mode, trimStop: $('trim-stop-toggle').checked };
    if ($('countdown-toggle').checked && purpose === 'take') {
      $('countdown').hidden = false;
      for (let count = 3; count > 0; count--) {
        if (state.phase !== 'countdown' || attempt !== state.attempt) return;
        $('countdown').textContent = count;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (attempt === state.attempt) $('countdown').hidden = true;
    }
    if (state.phase !== 'countdown' || attempt !== state.attempt) return;
    await state.context.resume();
    if (attempt !== state.attempt) return;
    state.capture.recordedAt = new Date().toISOString();
    state.chunks = []; state.started = performance.now(); state.phase = 'recording';
    state.node.port.postMessage({ type: 'start' });
    $('record-state').lastChild.textContent = '録音中';
    $('practice-state').textContent = purpose === 'practice' ? '録音中' : '';
    state.autoStop = setTimeout(() => { stopRecording(); toast('90秒で自動停止しました。'); }, 90000);
    updateControls();
  } catch (cause) {
    state.phase = 'idle'; state.purpose = null; $('countdown').hidden = true; updateControls(); report(cause);
  }
}
function encodeWave(chunks, sampleRate) {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const buffer = new ArrayBuffer(44 + length * 2); const view = new DataView(buffer);
  const tag = (offset, text) => [...text].forEach((character, index) => view.setUint8(offset + index, character.charCodeAt(0)));
  tag(0, 'RIFF'); view.setUint32(4, 36 + length * 2, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, 'data'); view.setUint32(40, length * 2, true);
  let position = 44, power = 0, peak = 0, clippedSamples = 0;
  for (const chunk of chunks) for (const sample of chunk) {
    const bounded = Math.max(-1, Math.min(1, sample));
    view.setInt16(position, Math.round(bounded * (bounded < 0 ? 32768 : 32767)), true); position += 2;
    power += sample * sample; peak = Math.max(peak, Math.abs(sample));
    if (Math.abs(sample) >= 0.999) clippedSamples++;
  }
  return {
    blob: new Blob([buffer], { type: 'audio/wav' }), sampleRate, samples: length, duration: length / sampleRate,
    rmsDb: 20 * Math.log10(Math.max(1e-10, Math.sqrt(power / Math.max(1, length)))), peak, clippedSamples,
  };
}
const STOP_TRIM_SECONDS = 0.3;
async function withStopTrim(take, enabled) {
  const original = take.originalWave || Object.fromEntries(
    ['blob', 'sampleRate', 'samples', 'duration', 'rmsDb', 'peak', 'clippedSamples'].map((key) => [key, take[key]]));
  if (!enabled || original.duration < 1) return { ...take, ...original, tailTrimSeconds: 0 };
  // Slice our PCM16 mono WAV without resampling. Keep the original for exact restoration.
  const data = await original.blob.arrayBuffer();
  const source = new DataView(data);
  if (source.getUint16(20, true) !== 1 || source.getUint16(22, true) !== 1 ||
      source.getUint16(34, true) !== 16 || source.getUint32(40, true) !== original.samples * 2 ||
      data.byteLength !== 44 + original.samples * 2) throw new Error('このWAV形式は編集できません。');
  const removed = Math.round(STOP_TRIM_SECONDS * original.sampleRate);
  const samples = original.samples - removed;
  const buffer = data.slice(0, 44 + samples * 2); const view = new DataView(buffer);
  view.setUint32(4, 36 + samples * 2, true); view.setUint32(40, samples * 2, true);
  let power = 0, peak = 0, clippedSamples = 0;
  for (let index = 0; index < samples; index++) {
    const value = view.getInt16(44 + index * 2, true);
    const sample = value / (value < 0 ? 32768 : 32767);
    power += sample * sample; peak = Math.max(peak, Math.abs(sample));
    if (Math.abs(sample) >= 0.999) clippedSamples++;
  }
  return { ...take, originalWave: original, blob: new Blob([buffer], { type: 'audio/wav' }),
    samples, duration: samples / original.sampleRate, tailTrimSeconds: removed / original.sampleRate,
    rmsDb: 20 * Math.log10(Math.max(1e-10, Math.sqrt(power / samples))), peak, clippedSamples };
}
async function changeStopTrim() {
  const take = chosenTake();
  if (!take || state.unsaved) return;
  if (!confirmRatingDiscard()) { $('trim-take-toggle').checked = Boolean(take.tailTrimSeconds); return; }
  try {
    const updated = await withStopTrim(take, $('trim-take-toggle').checked);
    if (updated.samples !== take.samples && take.assessment) {
      updated.assessment = null;
      updated.assessmentHistory = [...(take.assessmentHistory || []), {
        action: 'audio_changed', previousAssessment: take.assessment, changedAt: new Date().toISOString(),
      }];
    }
    await put('takes', updated);
    state.takes[state.takes.findIndex((item) => item.id === take.id)] = updated;
    render();
  } catch (cause) { renderReview(); throw cause; }
}
function originalPath(take) {
  return take.originalWave ? `originals/${take.condition}/${filename(take)}` : '';
}
async function stopRecording(manual = false) {
  if (state.phase === 'idle' || state.phase === 'saving') return;
  clearTimeout(state.autoStop);
  if (state.phase === 'countdown') {
    state.attempt++;
    state.phase = 'idle'; state.purpose = null; $('countdown').hidden = true; updateControls(); return;
  }
  state.phase = 'saving'; updateControls();
  const purpose = state.purpose;
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { state.stopResolve = null; reject(new Error('録音の停止に時間がかかっています。接続を確認してください。')); }, 5000);
      state.stopResolve = () => { clearTimeout(timeout); resolve(); };
      state.node.port.postMessage({ type: 'stop' });
    });
    const wave = encodeWave(state.chunks, state.context.sampleRate);
    if (!wave.samples) throw new Error('音声を取得できませんでした。マイクを再接続してください。');
    if (purpose === 'practice') {
      if (state.practiceURL) URL.revokeObjectURL(state.practiceURL);
      state.practiceURL = URL.createObjectURL(wave.blob);
      $('practice-audio').src = state.practiceURL; $('practice-audio').hidden = false;
      $('practice-state').textContent = `${wave.duration.toFixed(1)}秒 · 回聴して確認してください。`;
    } else {
      const previous = state.takes.filter((take) => take.sentenceId === state.capture.sentence.id && take.condition === state.capture.condition);
      let take = {
        ...wave, id: crypto.randomUUID(), sessionId: state.session.id, sentenceId: state.capture.sentence.id,
        text: state.capture.sentence.text, condition: state.capture.condition,
        number: Math.max(0, ...previous.map((item) => item.number)) + 1,
        recordedAt: state.capture.recordedAt, rating: null, note: '', deviceSettings: { ...state.micSettings },
      };
      if (manual && state.capture.trimStop) take = await withStopTrim(take, true);
      state.takes.push(take); state.viewTake = take.id;
      try { await put('takes', take); }
      catch (cause) { state.unsaved = take; report(cause); }
      render();
      if (state.unsaved) error('この録音をブラウザに保存できませんでした。移動せず「このテイクを保存」でWAVをダウンロードしてください。');
      else toast('録音を保存しました。担当者が回聴・評価してから採用してください。');
    }
  } catch (cause) { report(cause); }
  finally {
    state.phase = 'idle'; state.purpose = null;
    $('record-state').lastChild.textContent = '録音待ち'; updateControls();
  }
}

function filename(take) {
  return `${state.session.speakerId}_${take.sentenceId}_${take.condition}_take${String(take.number).padStart(2, '0')}.wav`;
}
function download(blob, name) {
  const url = URL.createObjectURL(blob); const link = document.createElement('a');
  link.href = url; link.download = name; document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
function csv(rows) {
  return '\uFEFF' + rows.map((row) => row.map((value) => `"${String(value ?? '').replaceAll('"', '""')}"`).join(',')).join('\r\n') + '\r\n';
}
async function exportZip(toDrive = false) {
  if (state.busy && !$('export-dialog').open) return;
  if (ratingDirty()) { error('担当者評価を保存するか、変更を戻してからデータを保存してください。'); return; }
  state.busy = true; updateControls();
  $('confirm-export').disabled = true; $('include-all').disabled = true;
  try {
    if (typeof JSZip === 'undefined') throw new Error('ZIPライブラリを読み込めません。ページを再読み込みしてください。');
    const zip = new JSZip(); const all = $('include-all').checked;
    const selected = new Set(Object.values(state.session.selected));
    const takes = state.takes.filter((take) => all || selected.has(take.id));
    if (!takes.length) throw new Error('保存対象がありません。録音するか、未採用テイクを含めてください。');
    if (state.unsaved) throw new Error('端末に未保存の録音があります。先にWAVを保存してください。');
    if (toDrive && (!drive.registered(state.session) || !$('drive-code').value.trim())) {
      throw new Error('話者IDのクラウド登録と収録コードを確認してください。');
    }
    if (toDrive && takes.reduce((sum, take) => sum + take.blob.size + (take.originalWave?.blob.size || 0), 0) > drive.maxBytes) {
      throw new Error('録音が128 MiBを超えています。採用テイクのみで送信するか、端末にZIPを保存してください。');
    }
    const signature = JSON.stringify([state.session, all, takes.map(({ blob, originalWave, ...metadata }) => metadata)]);
    if (toDrive && drive.cache?.signature === signature) {
      await sendDriveZip(drive.cache.blob, takes.length); return;
    }
    const manifest = [['speaker_id', 'session_id', 'sentence_id', 'condition', 'take', 'selected', 'wav_path', 'text', 'sample_rate', 'samples', 'duration_sec', 'mumbling_rating', 'note', 'recorded_at', 'rms_dbfs', 'peak', 'clipped_samples', 'tail_trim_sec', 'original_wav_path', 'original_duration_sec',
      'take_id', 'mumbling_label', 'rating_source', 'rater_id', 'rated_at', 'rating_scale_version', 'rating_status']];
    for (const take of takes) {
      const path = `audio/${take.condition}/${filename(take)}`;
      zip.file(path, await take.blob.arrayBuffer());
      if (take.originalWave) zip.file(originalPath(take), await take.originalWave.blob.arrayBuffer());
      manifest.push([state.session.speakerId, state.session.id, take.sentenceId, take.condition, take.number, selected.has(take.id), path, take.text, take.sampleRate, take.samples, take.duration, take.rating, take.note, take.recordedAt, take.rmsDb, take.peak, take.clippedSamples, take.tailTrimSeconds || 0, originalPath(take), take.originalWave?.duration ?? take.duration,
        take.id, ...ratingFields(take)]);
    }
    const labelColumns = ['mumbling_label', 'rating_source', 'rater_id', 'rated_at', 'rating_scale_version', 'rating_status'];
    const pairs = [['speaker_id', 'sentence_id', 'text', 'clean_wav', 'mumbling_wav', 'complete',
      ...labelColumns.map((key) => 'h_' + key), ...labelColumns.map((key) => 'm_' + key), 'labels_complete']];
    for (const sentence of state.script.sentences) {
      const h = takes.find((take) => take.id === state.session.selected[`H${sentence.id}`]);
      const m = takes.find((take) => take.id === state.session.selected[`M${sentence.id}`]);
      pairs.push([state.session.speakerId, sentence.id, sentence.text, h ? `audio/H/${filename(h)}` : '', m ? `audio/M/${filename(m)}` : '', Boolean(h && m),
        ...ratingFields(h), ...ratingFields(m), Boolean(assessmentFor(h) && assessmentFor(m))]);
    }
    zip.file('manifest.csv', csv(manifest)); zip.file('pairs.csv', csv(pairs));
    zip.file('label_schema.json', JSON.stringify({ ...RATING_SCALE, field: 'mumbling_label',
      missing: 'null in JSON / empty in CSV; never infer from H/M condition',
      legacyField: 'mumbling_rating is the old participant self-report; not an operator label',
      appliesTo: 'current audio/ WAV only, not originals/ backup', }, null, 2));
    zip.file('LABELS.txt', 'mumbling_label: operator-assigned ordinal level 1-5, not an objective or automatic score.\nH/M is the requested speaking condition, independent of the observed rating.\nEmpty label means unrated, NOT level 0 or clear speech.\nmumbling_rating retains legacy participant self-ratings only. Do not use it as an operator label.\nmanifest.csv includes per-take labels, rater_id, rated_at and scale version. pairs.csv includes h_/m_ labels for the selected takes and labels_complete.\nsession.json retains assessmentHistory. Labels apply only to audio/ WAVs, not originals/ backups.\n');
    zip.file('script.txt', state.script.source_text);
    zip.file('session.json', JSON.stringify({
      ...state.session, exportedAt: new Date().toISOString(), appVersion: '1.2.0-public',
      scriptVersion: state.script.version, exportedScriptSha256: state.script.script_sha256, referencePolicy: 'No reference audio is provided or loaded.',
      audioFormat: 'PCM16 mono WAV; browser AudioContext sample rate; no normalization; optional 0.3-second end trim with original preserved',
      alignment: 'Same text only. Recordings are not frame-aligned.',
      labelSchema: RATING_SCALE,
      userAgent: navigator.userAgent,
      takes: takes.map(({ blob, reference, originalWave, ...metadata }) => ({
        ...metadata, file: `audio/${metadata.condition}/${filename(metadata)}`,
        mumbling_label: assessmentFor(metadata)?.level ?? null,
        rating_source: assessmentFor(metadata)?.source ?? null,
        original: originalWave ? { ...Object.fromEntries(Object.entries(originalWave).filter(([key]) => key !== 'blob')), file: originalPath({ ...metadata, originalWave }) } : null,
      })),
    }, null, 2));
    zip.file('README.txt', 'H = 通常のハキハキ発話 / clear speech\nM = もごもご発話 / mumbled speech\nmanifest.csv: all exported takes; selected=true identifies accepted takes.\npairs.csv: accepted same-text pairs only; empty paths indicate missing selections.\nThe two conditions are NOT time-aligned. No loudness normalization was applied. Optional fixed end trimming is recorded in tail_trim_sec; original_wav_path points to the unmodified backup. pairs.csv points to the current reviewed version. This is NOT automatic click detection or speech alignment.\nmumbling_label is the operator-assigned subjective level; see LABELS.txt. mumbling_rating retains legacy participant self-report only. Neither is an objective score.\nReference and practice audio are not included. Keep these recordings within the approved research scope.\n');
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, (metadata) => {
      $('export-status').textContent = `作成中 ${Math.round(metadata.percent)}%`;
    });
    if (toDrive) {
      drive.cache = { signature, blob };
      await sendDriveZip(blob, takes.length);
    } else {
      download(blob, `${state.session.speakerId}_${state.session.created.slice(0, 10)}_${state.session.id.slice(0, 8)}.zip`);
      $('export-status').textContent = `${takes.length}テイクを書き出しました。ダウンロードしたZIPを確認してください。`;
    }
  } catch (cause) { $('export-status').textContent = cause.message; report(cause); }
  finally {
    state.busy = false; updateControls();
    $('confirm-export').disabled = false; $('include-all').disabled = false;
  }
}

function draw() {
  liveSpectrum.draw(state.analyser, state.context?.sampleRate, state.phase);
  const canvas = $('waveform'); const scale = window.devicePixelRatio || 1;
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
    canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
  }
  const context = canvas.getContext('2d'); context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, width, height); context.lineWidth = 1.5;
  context.strokeStyle = state.phase === 'recording' ? '#ba4d5c' : '#177467';
  context.beginPath();
  let power = 0;
  if (state.analyser) {
    const data = new Float32Array(state.analyser.fftSize); state.analyser.getFloatTimeDomainData(data);
    for (let index = 0; index < data.length; index++) {
      const x = index * width / (data.length - 1); const y = height / 2 - data[index] * height * 0.46;
      if (!index) context.moveTo(x, y); else context.lineTo(x, y);
      power += data[index] * data[index];
    }
    const rms = Math.sqrt(power / data.length); const db = 20 * Math.log10(Math.max(rms, 1e-10));
    $('level-meter').value = Math.max(0, Math.min(1, (db + 60) / 60));
    $('level-text').textContent = `${Math.max(-99, db).toFixed(0)} dBFS`;
  } else {
    context.moveTo(0, height / 2); context.lineTo(width, height / 2);
    $('level-meter').value = 0; $('level-text').textContent = '— dBFS';
  }
  context.stroke();
  if (state.phase === 'recording') {
    const elapsed = (performance.now() - state.started) / 1000;
    $('timer').textContent = `${String(Math.floor(elapsed / 60)).padStart(2, '0')}:${(elapsed % 60).toFixed(1).padStart(4, '0')}`;
  }
  requestAnimationFrame(draw);
}


function bindEvents() {
  $('drive-register').onclick = () => action(registerDriveSpeaker);
  $('new-session').onclick = () => action(newSession);
  $('session-select').onchange = () => action(() => selectSession($('session-select').value));
  $('speaker-id').onchange = () => action(async () => {
    const value = $('speaker-id').value.trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(value)) {
      $('speaker-id').classList.add('invalid');
      throw new Error('話者IDは半角英数字・ハイフン・アンダースコア（1〜32文字）で入力してください。');
    }
    $('speaker-id').classList.remove('invalid'); error('');
    state.session.speakerId = value; await saveSession(); await refreshSessions();
  });
  $('mode-h').onclick = () => action(() => moveTo(state.index, 'H'));
  $('mode-m').onclick = () => action(() => moveTo(state.index, 'M'));
  $('previous').onclick = () => action(() => step(-1));
  $('next').onclick = () => action(() => step(1));
  $('furigana-toggle').onchange = () => $('sentence-text').classList.toggle('hide-ruby', !$('furigana-toggle').checked);
  $('enable-microphone').onclick = () => action(() => state.stream ? disconnectMicrophone() : connectMicrophone());
  $('microphone-select').onchange = () => action(async () => { if (state.stream) await connectMicrophone(); });
  $('record-button').onclick = () => startRecording('take');
  $('stop-button').onclick = () => stopRecording(true);
  $('take-select').onchange = () => {
    if (locked()) return;
    if (!confirmRatingDiscard()) { $('take-select').value = chosenTake().id; return; }
    state.viewTake = $('take-select').value; renderReview(); updateControls();
  };
  const ratingEdited = () => {
    $('rating-status').textContent = ratingDirty() ? '担当者評価：変更あり（未保存）' : '担当者評価：変更なし';
    updateControls();
  };
  $('rating').onchange = ratingEdited;
  $('rater-id').oninput = ratingEdited;
  $('save-rating').onclick = () => action(saveAssessment);
  $('take-note').onchange = () => action(async () => {
    const take = chosenTake(); take.note = $('take-note').value.trim(); await put('takes', take);
  });
  $('accept-next').onclick = () => action(async () => {
    const take = chosenTake(); if (!take || state.unsaved) return;
    if (!assessmentFor(take) || ratingDirty()) throw new Error('担当者評価を保存してから採用してください。');
    const wasComplete = Object.keys(state.session.selected).length === recordingCount();
    state.session.selected[positionKey()] = take.id; await saveSession();
    const complete = Object.keys(state.session.selected).length === recordingCount();
    await step(1);
    if (complete && !wasComplete) {
      toast(drive.enabled ? '全発話を採用しました。Driveに送信して保存してください。' : '全発話を採用しました。ZIPの保存を開始します。');
      $('include-all').checked = true;
      showExport();
      if (!drive.enabled) await exportZip();
    }
  });
  $('trim-take-toggle').onchange = () => action(changeStopTrim);
  $('download-original').onclick = () => {
    const take = chosenTake();
    if (take?.originalWave) download(take.originalWave.blob, filename(take).replace('.wav', '__original.wav'));
  };
  $('delete-take').onclick = () => action(deleteTake);
  $('download-take').onclick = () => { const take = chosenTake(); if (take) download(take.blob, filename(take)); };
  $('help-button').onclick = () => $('guide-dialog').showModal();
  $('practice-button').onclick = () => $('practice-dialog').showModal();
  $('practice-start').onclick = () => startRecording('practice');
  $('practice-stop').onclick = () => stopRecording();
  $('practice-dialog').addEventListener('cancel', (event) => { if (isRecording()) event.preventDefault(); });
  $('export-dialog').addEventListener('cancel', (event) => { if (state.busy) event.preventDefault(); });
  document.querySelectorAll('.close-dialog').forEach((button) => {
    button.onclick = () => {
      if (isRecording() || state.busy) return;
      button.closest('dialog').close(); $('practice-audio').pause();
    };
  });
  document.querySelectorAll('audio').forEach((audio) => audio.addEventListener('play', () => {
    if (isRecording()) audio.pause();
    else document.querySelectorAll('audio').forEach((other) => { if (other !== audio) other.pause(); });
  }));
  $('export-button').onclick = showExport;
  $('confirm-export').onclick = () => { if (!state.busy) return exportZip(false); };
  $('confirm-drive').onclick = () => { if (!state.busy) return exportZip(true); };
  window.addEventListener('beforeunload', (event) => {
    if (isRecording() || state.busy || state.unsaved || ratingDirty()) { event.preventDefault(); event.returnValue = ''; }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && isRecording()) {
      stopRecording(); error('画面が非表示になったため録音を停止しました。途中で切れていないか確認してください。');
    }
  });
}

async function initialize() {
  icons();
  try {
    const response = await fetch('assets/script.json?v=20261018-1', { cache: 'no-store' });
    if (!response.ok) throw new Error('原稿を取得できません。ページを再読み込みしてください。');
    state.latestScript = await response.json();
    $('mumbling-guide').textContent = state.latestScript.mumbling_instruction?.join('\n') || $('mumbling-guide').innerText;
    const legacyResponse = await fetch('assets/script-15.json?v=20261018-1', { cache: 'no-store' });
    if (!legacyResponse.ok) throw new Error('旧版原稿を取得できません。ページを再読み込みしてください。');
    state.scripts = [state.latestScript, await legacyResponse.json()];
    state.script = state.latestScript;
    state.db = await openDatabase();
    state.sessions = await getAll('sessions');
    const last = localStorage.getItem(STORAGE_PREFIX + 'current-session');
    const hasLatest = state.sessions.some((session) => matchesScript(state.latestScript, session.scriptSha256));
    if (state.sessions.length && !hasLatest) {
      await newSession();
      toast('新しい原稿でセッションを作成しました。以前の録音はセッション一覧から確認できます。');
    } else if (state.sessions.some((session) => session.id === last)) {
      await selectSession(last); await refreshSessions();
    } else await newSession();
    bindEvents(); draw();
    if (navigator.locks) navigator.locks.request(STORAGE_PREFIX + 'single-tab', { ifAvailable: true }, async (lock) => {
      if (!lock) {
        state.tabBlocked = true; updateControls();
        error('別のタブで収録ページが開いています。そちらを閉じ、このページを再読み込みしてください。');
        return;
      }
      await new Promise(() => {});
    });
    if (!window.isSecureContext || !navigator.mediaDevices) error('マイクには localhost または HTTPS が必要です。HTTPSの公開URLまたはlocalhostで開いてください。');
    if (!localStorage.getItem(STORAGE_PREFIX + 'guide-seen')) {
      $('guide-dialog').showModal();
      $('guide-dialog').addEventListener('close', () => localStorage.setItem(STORAGE_PREFIX + 'guide-seen', '1'), { once: true });
    }
  } catch (cause) {
    state.tabBlocked = true;
    document.querySelectorAll('button,input,select').forEach((element) => { element.disabled = true; });
    report(cause);
  }
}
initialize();
