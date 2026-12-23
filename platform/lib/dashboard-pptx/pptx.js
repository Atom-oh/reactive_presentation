import { deckSlug } from './deck-name.js';
import { api, hasSession, initialize, notifyHub, onAccountChange, retryLogin, sharedStorage } from './session.js';

const $ = id => document.getElementById(id);
const JOBS = 'pptx/jobs';
const FILE_LIMIT = 96 * 1024 * 1024;

const messages = {
  too_large: '파일이 96 MB보다 큽니다. 그림을 압축하거나 슬라이드를 나눠서 올려 주세요.',
  slug_taken: '같은 주소의 발표자료가 이미 있습니다. 다른 이름을 입력해 다시 올려 주세요.',
  daily_limit: '오늘 사용할 수 있는 횟수를 모두 썼습니다. 내일 다시 시도하세요.',
  too_many_running: '다른 파일을 처리하는 중이라 시작하지 못했습니다. 끝난 뒤 다시 시도하세요. 올린 파일은 목록에 남아 있습니다.',
  already_started: '이미 변환을 시작한 파일입니다.',
  not_uploaded: '파일이 끝까지 올라가지 않았습니다. 이 파일은 삭제하고 다시 올려 주세요.',
  not_started: '변환을 시작하지 못했습니다. 잠시 후 다시 시도하세요.',
  stopped: '변환이 중간에 멈췄습니다. 다시 시도하세요.',
  not_ready: '아직 준비되지 않았습니다. 잠시 후 다시 시도하세요.',
  busy: '아직 처리하는 중입니다. 잠시 후 다시 시도하세요.',
  no_original: '원본 그림이 없는 슬라이드가 있습니다.',
  job_changed: '다른 창에서 이 파일을 바꿨습니다. 목록에서 다시 열어 주세요.',
  stale_base: '게시한 뒤 다른 곳에서 새 버전이 만들어졌습니다. 이 파일로는 덮어쓸 수 없습니다. 다른 이름으로 올려 주세요.',
  unsafe_output: '변환 결과에 게시할 수 없는 내용이 있어 멈췄습니다. 관리자에게 알려 주세요.',
  not_found: '파일을 찾을 수 없습니다. 삭제되었거나 보관 기간이 지났습니다.',
};
const explain = error => (error instanceof TypeError ? '연결을 확인하고 다시 시도하세요.' : messages[error.code] ?? error.message);

const STEPS = [['upload', '올리기'], ['check', '파일 검사'], ['convert', '변환'], ['originals', '원본 그림'], ['results', '결과 그림'], ['compare', '비교']];
let baseUrl;
let job; // the job on screen, as the API last described it
let turn = 0; // changes with every view, so an answer for an earlier one is dropped
let uploading;
let sending = Promise.resolve(); // the upload's request under way

function message(text = '', error = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}

function show(view, heading) {
  for (const id of ['start', 'working', 'failed', 'compare', 'done']) $(id).hidden = id !== view;
  window.scrollTo(0, 0);
  if (heading) $(heading).focus({ preventScroll: true });
  return ++turn;
}

/** Runs one action of the user; its button cannot be pressed twice meanwhile. */
async function run(action, button) {
  if (button?.disabled) return;
  if (button) button.disabled = true;
  message();
  try {
    await action();
  } catch (error) {
    if (!hasSession()) {
      for (const id of ['start', 'working', 'failed', 'compare', 'done']) $(id).hidden = true;
      $('login').hidden = false;
    }
    message(explain(error), true);
  } finally {
    if (button) button.disabled = false;
  }
}
const click = (id, action) => $(id).addEventListener('click', () => run(action, $(id)));
const wait = ms => new Promise(done => setTimeout(done, ms));

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function ask(id) {
  const dialog = $(id);
  dialog.returnValue = '';
  dialog.showModal();
  dialog.querySelector('[autofocus]').focus(); // browsers ignore autofocus in a frame of another site
  return new Promise(done => dialog.addEventListener('close', () => done(dialog.returnValue), { once: true }));
}

// The list and the form

const deckAddress = () => baseUrl + '/' + (job.customer ? job.customer + '/' : '') + job.slug + '/';
const STATES = {
  uploading: ['변환 시작 전', 'pending'], waiting: ['변환 대기 중', 'pending'], running: ['변환 중', 'pending'],
  ready: ['비교하고 게시', ''], failed: ['변환 실패', 'withdrawn'],
};

async function openStart() {
  job = undefined;
  const now = show('start');
  const { jobs, keepDays } = await api(JOBS);
  if (now !== turn) return;
  $('keepDays').textContent = keepDays;
  $('jobs').replaceChildren(...jobs.map(item => {
    const [state, className] = item.published ? ['게시함', 'published'] : STATES[item.progress.state];
    const card = element('button', undefined, 'card ' + className);
    card.append(element('small', state), element('h3', item.title),
      element('p', new Date(item.createdAt).toLocaleString('ko-KR') + '에 올림, ' + new Date(item.expiresAt * 1000).toLocaleString('ko-KR') + '에 삭제'));
    card.onclick = () => run(() => open(item.id), card);
    return card;
  }));
  $('earlier').hidden = !jobs.length;
}

async function fillTargets() {
  const workspace = await api('workspace');
  if (!workspace.canPublish) throw new Error('이 계정에는 게시 권한이 없습니다.');
  const { customers } = await api('customers');
  const everyone = element('optgroup');
  everyone.label = '전체 공개';
  everyone.append(new Option('공개 / 미분류', 'public'), ...workspace.folders.map(({ name, id }) => new Option('공개 / ' + name, 'folder:' + id)));
  const locked = element('optgroup');
  locked.label = '고객 전용 (비밀번호 필요)';
  locked.append(...customers.map(({ name }) => new Option('고객 / ' + name, 'customer:' + name)));
  const choose = new Option('선택하세요', '', true, true);
  choose.disabled = true;
  $('target').replaceChildren(choose, everyone, ...(customers.length ? [locked] : []));
}

async function showAddress() {
  const name = $('title').value;
  const hint = $('address');
  try {
    const slug = name.trim() ? await deckSlug(name) : '';
    if (name !== $('title').value) return;
    hint.textContent = slug ? '주소는 /' + slug + '/ 로 끝납니다.' : '한글, 대소문자, 공백, 기호를 쓸 수 있습니다.';
    $('title').setCustomValidity('');
  } catch (error) {
    if (name !== $('title').value) return;
    hint.textContent = error.message;
    $('title').setCustomValidity(error.message);
  }
}
$('title').addEventListener('input', showAddress);

const size = bytes => (bytes < 104858 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB');
function picked(kind) {
  const file = $(kind).files[0];
  $(kind + 'Name').textContent = file ? file.name + ' (' + size(file.size) + ')' : '선택한 파일 없음';
  $(kind).setCustomValidity(!file ? '' : file.size > FILE_LIMIT ? messages.too_large
    : file.size && file.name.toLowerCase().endsWith('.' + kind) ? '' : kind.toUpperCase() + ' 파일을 선택하세요.');
  if (!$(kind).validity.valid) $(kind).reportValidity();
}
$('pptx').addEventListener('change', () => {
  picked('pptx');
  const file = $('pptx').files[0];
  if (file && !$('title').value) {
    $('title').value = file.name.replace(/\.pptx$/i, '').normalize('NFC').slice(0, 160);
    showAddress();
  }
});
$('pdf').addEventListener('change', () => {
  picked('pdf');
  $('clearPdf').hidden = !$('pdf').files.length;
});
$('clearPdf').addEventListener('click', () => {
  $('pdf').value = '';
  $('pdf').dispatchEvent(new Event('change'));
  $('pdf').focus();
});

// Upload and conversion

const base64 = blob => new Promise((done, fail) => {
  const reader = new FileReader();
  reader.onload = () => done(reader.result.slice(reader.result.indexOf(',') + 1));
  reader.onerror = () => fail(new Error('파일을 읽지 못했습니다. 다시 선택하세요.'));
  reader.readAsDataURL(blob);
});

/** One piece, tried again after a lost connection for as long as its view is open. */
async function sendPiece(path, blob, now) {
  const data = await base64(blob);
  for (let attempt = 1; ; attempt++) {
    try {
      return await api(path, 'PUT', { data });
    } catch (error) {
      if (attempt === 4 || now !== turn || !(error instanceof TypeError || error.status >= 500 || error.status === 429)) throw error;
      await wait(1000 * 2 ** attempt);
      if (now !== turn) throw error;
    }
  }
}

function showStep(step, text, value) {
  const at = STEPS.findIndex(([name]) => name === step);
  $('steps').replaceChildren(...STEPS.map(([, label], index) => {
    const item = element('li', label, index < at ? 'past' : index === at ? 'now' : '');
    if (index === at) item.setAttribute('aria-current', 'step');
    return item;
  }));
  $('barText').textContent = text;
  if (value === undefined) $('bar').removeAttribute('value');
  else $('bar').value = value;
}

$('upload').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    const pptx = $('pptx').files[0];
    const pdf = $('pdf').files[0];
    const [kind, value] = $('target').value.split(/:(.*)/s);
    const created = await api(JOBS, 'POST', {
      name: $('title').value, customer: kind === 'customer' ? value : null, folderId: kind === 'folder' ? value : null,
      pptxBytes: pptx.size, ...(pdf ? { pdfBytes: pdf.size } : {}),
    });
    job = created;
    $('workingTitle').textContent = job.title;
    $('leave').textContent = '올리는 동안에는 이 창을 닫지 마세요.';
    $('cancelUpload').hidden = false;
    $('toStart').hidden = true;
    const now = show('working', 'workingTitle');
    message('파일을 올리고 있습니다.');
    uploading = true;
    try {
      const total = pptx.size + (pdf?.size ?? 0);
      let sent = 0;
      showStep('upload', '0 / ' + size(total), 0);
      for (const [name, file] of [['pptx', pptx], ...(pdf ? [['pdf', pdf]] : [])]) {
        for (let n = 0; n * created.pieceBytes < file.size; n++) {
          const piece = file.slice(n * created.pieceBytes, (n + 1) * created.pieceBytes);
          await (sending = sendPiece(JOBS + '/' + created.id + '/parts/' + name + '/' + n, piece, now));
          if (now !== turn) return;
          sent += piece.size;
          showStep('upload', size(sent) + ' / ' + size(total), sent / total);
        }
      }
      const started = await (sending = api(JOBS + '/' + created.id + '/start', 'POST'));
      if (now !== turn) return;
      job = started;
    } catch (error) {
      if (now !== turn) return; // cancelled
      await openStart().catch(() => {});
      throw error;
    } finally {
      uploading = false;
    }
    $('upload').reset();
    for (const name of ['pptx', 'pdf']) $(name).dispatchEvent(new Event('change'));
    showAddress();
    if (now === turn) await follow();
  }, $('send'));
});
window.addEventListener('beforeunload', event => { if (uploading) event.preventDefault(); });

click('cancelUpload', async () => {
  const { id } = job;
  await openStart().catch(() => {}); // the deletion matters more than the list
  await sending.catch(() => {}); // a piece that arrives after the deletion would stay behind
  try {
    await removeJob(id);
  } catch (error) {
    throw new Error('올리기를 멈췄지만 파일이 목록에 남았습니다. 목록에서 삭제하세요. ' + explain(error));
  } finally {
    await openStart().catch(() => {});
  }
  message('올리기를 취소했습니다.');
});

async function open(id) {
  job = await api(JOBS + '/' + id);
  if (job.progress.state === 'uploading') return showUnstarted();
  await follow();
}

/** Shows how far the converter is until it is done. It goes on without this page. */
async function follow() {
  const { id } = job;
  if (job.progress.state === 'ready' && job.result) return showCompare();
  $('workingTitle').textContent = job.title;
  $('leave').textContent = '보통 1~4분 걸립니다. 이 창을 닫아도 변환은 계속되고, 나중에 올린 파일 목록에서 열 수 있습니다.';
  $('cancelUpload').hidden = true;
  $('toStart').hidden = false;
  const now = show('working', 'workingTitle');
  let last;
  let misses = 0;
  while (now === turn) {
    const { state, step, done, total } = job.progress;
    if (state === 'failed') return showFailed(job.progress);
    if (state === 'ready' && job.result) return showCompare();
    const label = STEPS.find(([name]) => name === step)?.[1];
    if (label && label !== last) message(label + ' 단계입니다.');
    last = label ?? last;
    if (label) showStep(step, total && done ? label + ', ' + total + '장 중 ' + done + '장' : label, total && done ? done / total : undefined);
    else showStep('check', step === 'start' ? '변환 서버를 준비하고 있습니다. 1분 안에 시작합니다.' : '변환 순서를 기다리고 있습니다.');
    await wait(document.hidden ? 10000 : 2000);
    try {
      const next = await api(JOBS + '/' + id);
      if (now === turn) job = next;
      misses = 0;
    } catch (error) {
      if (!hasSession() || error.status === 404 || ++misses > 5) throw error;
    }
  }
}

function showFailed({ code, message: reason }) {
  $('failedTitle').textContent = job.title + ' 파일을 변환하지 못했습니다';
  $('reason').textContent = messages[code] ?? (reason || '변환하는 중 오류가 났습니다. PowerPoint에서 파일을 다시 저장해서 올려 주세요.');
  // Only a failure that is not about the file can end differently next time.
  $('retry').hidden = !['not_started', 'stopped', 'internal'].includes(code);
  $('retry').textContent = '다시 변환';
  message();
  show('failed', 'failedTitle');
}

/** The upload stopped, or every piece arrived but two other files were being converted. The API knows which. */
function showUnstarted() {
  $('failedTitle').textContent = job.title + ' 파일은 아직 변환하지 않았습니다';
  $('reason').textContent = '파일을 끝까지 올렸다면 변환을 시작하세요. 올리다가 멈췄다면 삭제하고 다시 올려 주세요.';
  $('retry').hidden = false;
  $('retry').textContent = '변환 시작';
  message();
  show('failed', 'failedTitle');
}
click('retry', async () => {
  job = await api(JOBS + '/' + job.id + '/start', 'POST');
  await follow();
});

/** The shared client gives no code for a refused deletion. The API has two: the job is gone, or it is being worked on. */
async function removeJob(id) {
  try {
    await api(JOBS + '/' + id, 'DELETE');
  } catch (error) {
    if (error.status || error.lostResponse || !hasSession()) throw error;
    const left = await api(JOBS + '/' + id).catch(gone => { if (gone.status !== 404) throw gone; });
    if (left) throw Object.assign(new Error(messages.busy), { code: 'busy' });
  }
}

async function remove() {
  $('questionText').textContent = job.title + '의 원본 파일과 변환 결과를 삭제할까요? ' +
    (job.published ? '게시한 발표자료는 그대로 남습니다.' : '아직 게시하지 않았습니다.');
  if (await ask('question') !== 'ok') return;
  await removeJob(job.id);
  await openStart();
  message('파일을 삭제했습니다.');
}
click('remove', remove);
click('removeFailed', remove);
for (const id of ['toStart', 'failedToStart', 'compareToStart']) click(id, openStart);

// Comparison

const chosen = new Set();
const cards = new Map(); // slide number → its list item
const loaded = []; // slides whose pictures are in memory, the oldest first
const KEEP = 16;
let watcher;
let queue = Promise.resolve();

// The share of the slide that looks different, in percent. Most of a slide is background: in real decks a missing
// chart gave 1.1, and text that only wraps differently stayed under 0.4.
const LARGE = 1;
const MEDIUM = 0.4;
const difference = value => (value === null ? ['비교할 수 없음', ''] : value >= LARGE ? ['차이 큼', 'large'] : value >= MEDIUM ? ['차이 보통', 'medium'] : ['차이 작음', 'small']);

function countChosen() {
  $('chosen').textContent = chosen.size ? chosen.size + '장을 원본 그림으로 바꿉니다.' : '모든 슬라이드를 변환 결과로 게시합니다.';
}

function slideCard(slide) {
  const item = element('li');
  const name = '슬라이드 ' + slide.n;
  const head = element('div', undefined, 'slide-head');
  const [text, level] = difference(slide.difference);
  head.append(element('h3', slide.n + '. ' + (slide.title || '제목 없음')));
  if (slide.hidden) head.append(element('span', '숨긴 슬라이드', 'badge'));
  head.append(element('span', text, 'badge ' + level));
  const pair = element('div', undefined, 'pair');
  for (const [kind, label] of [['original', '원본'], ['result', '변환 결과']]) {
    const figure = element('figure');
    const button = element('button', '불러오는 중…', 'picture');
    button.type = 'button';
    button.dataset.kind = kind;
    button.disabled = true;
    button.setAttribute('aria-label', name + ' ' + label + ' 크게 보기');
    button.onclick = () => zoom(slide, kind);
    figure.append(element('figcaption', label), button);
    pair.append(figure);
  }
  const swap = element('label', undefined, 'swap');
  const box = element('input');
  box.type = 'checkbox';
  box.checked = chosen.has(slide.n);
  box.disabled = !slide.original;
  box.setAttribute('aria-describedby', 'swap' + slide.n);
  box.onchange = () => {
    if (box.checked) chosen.add(slide.n);
    else chosen.delete(slide.n);
    countChosen();
  };
  const hint = element('span', slide.original ? '그림으로 바꾼 슬라이드는 게시한 뒤 편집할 수 없습니다. 글자는 계속 검색됩니다.'
    : '원본 그림이 없어서 바꿀 수 없습니다.', 'hint');
  hint.id = 'swap' + slide.n;
  swap.append(box, element('span', '원본 그림으로 바꾸기'), hint);
  item.append(head, pair, swap);
  item.slide = slide;
  return item;
}

function draw(item, pictures) {
  for (const button of item.querySelectorAll('.picture')) {
    const url = pictures?.[button.dataset.kind];
    button.disabled = !url;
    if (url) {
      const image = element('img');
      image.src = url;
      image.alt = '';
      button.replaceChildren(image);
    } else {
      button.textContent = pictures ? '그림이 없습니다' : '불러오는 중…';
    }
  }
}

function forget(n) {
  const at = loaded.indexOf(n);
  if (at >= 0) loaded.splice(at, 1);
}

/** Fetches the pictures of the slides near the screen, one request after another, and lets go of the oldest. */
function load(item) {
  const now = turn;
  const { n } = item.slide;
  if (item.pictures || item.asked) return;
  item.asked = true;
  queue = queue.then(async () => {
    if (now !== turn || !item.near) return;
    try {
      item.pictures = await api(JOBS + '/' + job.id + '/slides/' + n);
    } catch (error) {
      if (!hasSession()) return run(() => Promise.reject(error));
      if (now === turn) for (const button of item.querySelectorAll('.picture')) button.textContent = '그림을 불러오지 못했습니다';
      return;
    }
    if (now !== turn) return;
    draw(item, item.pictures);
    loaded.push(n);
    for (const old of loaded.filter(other => !cards.get(other).near).slice(0, Math.max(0, loaded.length - KEEP))) {
      forget(old);
      cards.get(old).pictures = undefined;
      draw(cards.get(old));
    }
  }).finally(() => { item.asked = false; });
}

function sortSlides() {
  const items = [...cards.values()];
  if ($('order').value === 'difference') items.sort((a, b) => (b.slide.difference ?? 101) - (a.slide.difference ?? 101) || a.slide.n - b.slide.n);
  else items.sort((a, b) => a.slide.n - b.slide.n);
  $('slides').append(...items);
}
$('order').addEventListener('change', () => {
  sortSlides();
  message($('order').selectedOptions[0].text + '로 정렬했습니다.');
});

async function showCompare() {
  const { result, build } = job;
  message();
  const now = show('compare', 'compareTitle');
  $('compareTitle').textContent = job.title;
  const large = result.slides.filter(slide => slide.difference === null || slide.difference >= LARGE).length;
  $('summary').textContent = '슬라이드 ' + result.slides.length + '장 중 원본과 많이 다른 슬라이드는 ' + (large ? large + '장입니다. ' : '없습니다. ') +
    '마음에 들지 않는 슬라이드는 원본 그림으로 바꿀 수 있습니다.' + (job.published ? ' 이미 게시한 자료이며, 다시 게시하면 새 버전이 됩니다.' : '');
  $('sourceNote').textContent = result.sourceNote ??
    (result.source === 'pdf' ? '' : '원본 그림은 서버가 그린 것이라 PowerPoint와 글꼴, 줄바꿈이 조금 다를 수 있습니다.');
  $('sourceNote').hidden = !$('sourceNote').textContent;
  $('noticeBox').hidden = !result.notice.length;
  $('noticeTitle').textContent = '변환하면서 빠지거나 단순해진 내용 ' + result.notice.length + '건';
  $('noticeBox').open = result.notice.length <= 5;
  $('notice').replaceChildren(...result.notice.map(line => element('li', line)));
  $('slides').style.setProperty('--ratio', result.ratio);
  chosen.clear();
  for (const n of build?.pictures ?? []) chosen.add(n);
  countChosen();
  cards.clear();
  loaded.length = 0;
  $('slides').replaceChildren();
  for (const slide of result.slides) cards.set(slide.n, slideCard(slide));
  sortSlides();
  watcher?.disconnect();
  watcher = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      target.near = isIntersecting;
      if (isIntersecting) load(target);
    }
  }, { rootMargin: '600px 0px' });
  for (const item of cards.values()) watcher.observe(item);
  if (['waiting', 'running'].includes(build?.progress.state)) {
    $('prepare').disabled = true;
    try {
      await finishBuild(now);
    } finally {
      $('prepare').disabled = false;
    }
    if (now === turn) message('게시할 파일을 만들었습니다. 게시 전 확인을 눌러 주세요.');
  }
}

const names = { original: '원본', result: '변환 결과' };
function zoom(slide, kind) {
  const { pictures } = cards.get(slide.n);
  const other = kind === 'original' ? 'result' : 'original';
  $('zoomTitle').textContent = '슬라이드 ' + slide.n + ' ' + names[kind];
  $('zoomImage').src = pictures[kind];
  $('zoomImage').alt = $('zoomTitle').textContent;
  $('swap').hidden = !pictures[other];
  $('swap').textContent = names[other] + ' 보기';
  $('swap').onclick = () => zoom(slide, other);
  if (!$('zoom').open) $('zoom').showModal();
}

// Building and publishing

async function finishBuild(now) {
  while (now === turn) {
    const { state, step, code } = job.build.progress;
    if (state === 'ready') return true;
    if (state === 'failed') throw Object.assign(new Error('게시할 파일을 만들지 못했습니다. 다시 시도하세요.'), { code: code === 'internal' ? undefined : code });
    message(state === 'waiting' ? '게시할 파일을 만들 순서를 기다리고 있습니다.' : step === 'start' ? '변환 서버를 준비하고 있습니다. 1분 안에 시작합니다.'
      : '게시할 파일을 만들고 점검하는 중입니다. 몇 초에서 30초쯤 걸립니다.');
    await wait(1500);
    const next = await api(JOBS + '/' + job.id);
    if (now !== turn) return false;
    job = next;
  }
  return false;
}

function describe() {
  const { quality, pictures } = job.build;
  const { slides, notes, links } = job.result;
  $('confirmName').textContent = job.title;
  $('confirmAddress').textContent = deckAddress();
  $('confirmScope').textContent = job.customer ? '고객 전용, ' + job.customer + ' 고객 비밀번호로 열람' : '전체 공개, 누구나 열람';
  $('confirmScore').textContent = quality ? quality.score + '점 ' + quality.label + (quality.partial ? ' (일부 항목은 점검하지 못함)' : '') : '점검하지 못했습니다.';
  const hidden = slides.filter(slide => slide.hidden).length;
  const cautions = [
    job.published && '이미 게시한 자료를 새 버전으로 바꿉니다.',
    pictures.length && '슬라이드 ' + pictures.length + '장은 원본 그림이라 편집할 수 없습니다.',
    hidden && '숨긴 슬라이드 ' + hidden + '장은 발표할 때 건너뛰지만, 공개된 파일 안에는 내용이 들어 있습니다. 보이면 안 되는 내용은 PPTX에서 지우고 다시 올리세요.',
    notes && '발표자 노트 ' + notes + '장은 게시하지 않습니다. 게시한 뒤 복사할 수 있습니다.',
    links && 'PPTX에 연결된 외부 파일 ' + links + '개는 가져오지 않았습니다.',
  ].filter(Boolean);
  $('cautions').replaceChildren(...cautions.map(line => element('li', line)));
  const findings = [...(quality?.caps ?? []).map(line => ({ message: line, slides: [] })), ...(quality?.findings ?? [])];
  $('findingsBox').hidden = !findings.length;
  $('findingsBox').open = findings.some(item => item.severity === 'critical');
  $('findingsTitle').textContent = '점검 결과 ' + findings.length + '건';
  $('findings').replaceChildren(...findings.map(item => element('li', (item.severity === 'critical' ? '중요: ' : '') + item.message +
    (item.slides.length ? ' (슬라이드 ' + item.slides.join(', ') + ')' : ''))));
}

click('prepare', async () => {
  const now = turn;
  const pictures = [...chosen].sort((a, b) => a - b);
  if (job.build?.progress.state !== 'ready' || job.build.pictures.join() !== pictures.join()) {
    job.build = await api(JOBS + '/' + job.id + '/build', 'POST', { pictures });
    if (now !== turn || !await finishBuild(now)) return;
    message();
  }
  describe();
  if (await ask('confirm') !== 'publish') return;
  message('게시하는 중입니다.');
  const { rev } = await api(JOBS + '/' + job.id + '/publish', 'POST', { buildId: job.build.id });
  job.published = { rev, buildId: job.build.id };
  if (now !== turn) return;
  message();
  $('doneTitle').textContent = job.title + ' 버전 ' + rev + '을 게시했습니다';
  $('live').href = $('live').textContent = deckAddress();
  $('doneNote').textContent = 'PDF는 몇 분 안에 만들어집니다. 내 발표자료에서 삭제하면 올린 원본 파일도 함께 삭제됩니다.';
  $('notes').hidden = !job.result.notes;
  show('done', 'doneTitle');
});
click('again', async () => open(job.id));
click('notes', async () => {
  const { text } = await api(JOBS + '/' + job.id + '/notes');
  try {
    await navigator.clipboard.writeText(text);
    message('발표자 노트를 복사했습니다.');
  } catch { // some browsers refuse after a request, or in a frame
    $('notesText').value = text;
    $('notesBox').showModal();
    $('notesText').select();
  }
});

// Start

$('login').addEventListener('click', () => (baseUrl ? notifyHub('retry') : retryLogin()));
onAccountChange(() => {
  if (!baseUrl || hasSession()) return;
  uploading = false;
  const switched = sharedStorage.getItem('remarp.session.v1');
  if (!switched) notifyHub('session', null);
  notifyHub(switched ? 'retry' : 'reload');
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

run(async () => {
  if (window.top === window) {
    const config = await (await fetch('/web.json', { cache: 'no-store' })).json();
    location.replace(config.baseUrl + '/hub/mine/');
    return;
  }
  const start = await initialize({ page: 'mine' });
  if (!start) return;
  baseUrl = start.baseUrl;
  const me = await api('me');
  $('home').href = $('public').href = baseUrl + '/';
  $('customersLink').href = baseUrl + '/hub/customers/';
  for (const link of [$('mine'), $('name'), ...document.querySelectorAll('.toMine')]) link.href = baseUrl + '/hub/mine/';
  $('name').textContent = (me.name || '발표자') + ' (로그인됨)';
  document.querySelector('header').hidden = false;
  try {
    await openStart();
  } catch (error) {
    show('start');
    $('start').hidden = true;
    throw error.code === 'forbidden' ? new Error('이 계정으로는 PPTX를 올릴 수 없습니다. 개인 계정으로 로그인하거나 관리자에게 요청하세요.') : error;
  }
  try {
    await fillTargets();
  } catch (error) {
    $('upload').hidden = true; // it cannot be sent without a place; the list still works
    throw error;
  }
});
