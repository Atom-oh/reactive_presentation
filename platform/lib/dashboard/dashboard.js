import { initialize, logout, api } from './session.js';
import { importSlides } from './import.js';

const $ = id => document.getElementById(id);
let baseUrl, me, workspace, customers, revision, dirty = false;

function message(text = '', error = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}

async function run(action) {
  $('app').inert = true;
  message();
  try {
    await action();
  } catch (error) {
    if (!me || !sessionStorage.getItem('session')) {
      if (dirty && me) sessionStorage.setItem('recovery', JSON.stringify({ ...draftFields(), sub: me.sub }));
      dirty = false;
      $('app').hidden = true;
      $('logout').hidden = true;
      $('name').textContent = '';
      $('login').hidden = false;
    }
    message(error.message, true);
  } finally {
    $('app').inert = false;
  }
}

function on(id, action, event = 'click') {
  $(id).addEventListener(event, e => {
    e.preventDefault();
    run(action);
  });
}

function show(view) {
  for (const id of ['list', 'editor', 'history', 'customers']) $(id).hidden = view !== id;
  $('library').setAttribute('aria-current', view !== 'customers');
  $('accounts').setAttribute('aria-current', view === 'customers');
  $('password').value = '';
  window.scrollTo(0, 0);
}

function card(parent, label, title, detail, action) {
  const button = document.createElement('button');
  button.className = 'card';
  for (const [tag, text] of [['small', label], ['h3', title], ['p', detail]]) {
    const el = document.createElement(tag);
    el.textContent = text;
    button.append(el);
  }
  button.onclick = () => run(action);
  $(parent).append(button);
}

const deckPath = (slug, customer) => baseUrl + '/' + (customer ? customer + '/' : '') + slug + '/';
const audience = customer => customer ? '고객 / ' + customer : '전체 공개';

async function refreshList() {
  workspace = await api('workspace');
  customers = workspace.canPublish || me.isAdmin ? (await api('customers')).customers : [];
  for (const id of ['drafts', 'decks', 'managed', 'clients', 'logoClient']) $(id).replaceChildren();
  for (const draft of workspace.drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    card('drafts', '비공개 / ' + new Date(draft.updatedAt).toLocaleDateString('ko-KR'), draft.title,
      '/' + draft.slug, async () => edit(await api('drafts/' + draft.slug)));
  }
  for (const deck of workspace.decks) {
    const role = deck.owned ? '소유자' : deck.editable ? '편집자' : '관리자';
    const state = deck.takenDown ? '게시 중단' : deck.headRev ? audience(deck.customer) : '게시 대기';
    card(deck.editable ? 'decks' : 'managed', role + ' / ' + state, deck.title,
      '/' + deck.slug + ' / 버전 ' + deck.headRev, () => historyView(deck.slug));
  }
  if (!$('drafts').childElementCount) $('drafts').textContent = '저장한 초안이 없습니다.';
  if (!$('decks').childElementCount) $('decks').textContent = '게시한 자료가 없습니다.';
  $('other').hidden = !$('managed').childElementCount;
  $('accounts').hidden = !me.isAdmin;
  $('publish').hidden = !workspace.canPublish;
  if (me.isAdmin) {
    for (const customer of customers) {
      $('logoClient').add(new Option(customer.name, customer.name));
      card('clients', '자료 ' + customer.decks + '개', '/' + customer.name + '/', '비밀번호 / 로고 관리', () => {
        $('customer').value = $('logoClient').value = customer.name;
        $('password').value = '';
        $('password').focus();
      });
    }
    $('logo').disabled = $('removeLogo').disabled = !customers.length;
  }
}

function leaveEditor() {
  if (dirty && !confirm('저장하지 않은 변경 사항을 버릴까요?')) return false;
  dirty = false;
  return true;
}

function edit(draft = {}) {
  revision = draft.revision || 0;
  dirty = !revision && !!draft.text;
  for (const field of ['slug', 'title', 'text', 'notes']) $(field).value = draft[field] || '';
  $('slug').readOnly = !!revision;
  $('saved').textContent = revision ? '서버에 저장됨' : '저장 전';
  show('editor');
  $('title').focus();
}

function draftFields() {
  return { title: $('title').value.trim(), text: $('text').value, notes: $('notes').value, slug: $('slug').value, revision };
}

async function save() {
  if (!$('draft').reportValidity()) return false;
  const draft = draftFields();
  const result = await api('drafts/' + draft.slug, 'PUT', draft);
  revision = result.revision;
  dirty = false;
  $('slug').readOnly = true;
  $('saved').textContent = '서버에 저장됨 / ' + new Date(result.updatedAt).toLocaleTimeString('ko-KR');
  return true;
}

async function historyView(slug) {
  const deck = await api('decks/' + slug);
  const info = workspace.decks.find(item => item.slug === slug);
  $('deckTitle').textContent = deck.title;
  $('versions').replaceChildren();
  $('deckActions').replaceChildren();
  const link = document.createElement('a');
  link.href = deckPath(slug, deck.customer);
  link.rel = 'noopener noreferrer';
  link.target = '_blank';
  link.textContent = (deck.customer ? '고객용 ' : '전체 공개 ') + link.pathname + ' ↗';
  if (!deck.takenDown && deck.headRev) $('deckActions').append(link);
  if (me.isAdmin) {
    const toggle = document.createElement('button');
    toggle.textContent = deck.takenDown ? '게시 재개' : '게시 중단';
    toggle.onclick = () => run(async () => {
      if (!confirm(audience(deck.customer) + ' / ' + slug + ' ' + toggle.textContent + '할까요?')) return;
      await api('decks/' + slug + '/takedown', 'POST', { hidden: !deck.takenDown });
      await refreshList();
      await historyView(slug);
    });
    $('deckActions').append(toggle);
  }
  for (const version of deck.versions.sort((a, b) => b.rev - a.rev)) {
    const row = document.createElement('div');
    row.className = 'row card';
    const date = document.createElement('span');
    const current = version.rev === deck.headRev;
    date.textContent = (current ? '현재 / ' : '') + '버전 ' + version.rev + ' / ' + new Date(version.createdAt).toLocaleString('ko-KR');
    row.append(date);
    if (!current && workspace.canPublish && info.editable && !deck.takenDown) {
      const restore = document.createElement('button');
      restore.textContent = '새 버전으로 복원';
      restore.onclick = () => confirmPublish(slug, deck, version.rev);
      row.append(restore);
    }
    $('versions').append(row);
  }
  show('history');
}

function confirmPublish(slug, existing, rev) {
  const select = $('audience');
  select.replaceChildren(new Option('게시 대상을 선택하세요', ''), new Option('전체 공개', '/'));
  for (const { name } of customers) select.add(new Option('고객 / ' + name, name));
  select.disabled = !!existing;
  if (existing) select.value = existing.customer || '/';
  $('question').textContent = rev ? '버전 ' + rev + ' 복원' : '게시 설정';
  select.onchange = () => {
    $('accept').disabled = !select.value;
    const customer = select.value === '/' ? null : select.value;
    $('path').textContent = select.value ? deckPath(slug, customer) : '';
    $('warning').textContent = select.value ?
      (customer ? '고객 비밀번호로 열람합니다.' : '누구나 열람할 수 있습니다.') +
      (existing ? ' 기존 발표자료 전체를 새 버전으로 교체합니다.' : '') : '';
  };
  select.onchange();
  $('accept').onclick = () => run(async () => {
    $('confirm').close();
    const customer = select.value === '/' ? null : select.value;
    const path = rev ? 'decks/' + slug + '/restore' : 'drafts/' + slug + '/publish';
    const result = await api(path, 'POST', {
      customer, rev, revision, baseRev: existing?.headRev || 0, requestId: crypto.randomUUID(),
    });
    await refreshList();
    await historyView(slug);
    message('버전 ' + result.rev + ' 게시 완료');
  });
  $('confirm').showModal();
}

async function logoChange(logo) {
  const customer = $('logoClient').value;
  if (!customer || !confirm('/' + customer + '/ 로고를 ' + (logo ? '변경' : '삭제') + '할까요?')) return;
  await api('admin/customers/' + customer + '/logo', 'PUT', { logo });
  message('고객 로고를 저장했습니다.');
}

on('login', () => {
  sessionStorage.removeItem('session');
  location.replace('/');
});
on('logout', async () => {
  if (!leaveEditor()) return;
  $('app').hidden = true;
  await logout();
});
on('library', async () => {
  if (!leaveEditor()) return;
  await refreshList();
  show('list');
});
on('accounts', () => { if (leaveEditor()) show('customers'); });
on('create', () => edit());
on('file', async () => {
  const file = $('file').files[0];
  $('file').value = '';
  if (file) edit(await importSlides(file));
}, 'change');
$('draft').oninput = () => { dirty = true; $('saved').textContent = '저장하지 않은 변경 사항'; };
on('draft', save, 'submit');
on('save', save);
on('publish', async () => {
  if (!await save()) return;
  await refreshList();
  const slug = $('slug').value;
  confirmPublish(slug, workspace.decks.find(deck => deck.slug === slug));
});
on('preview', async () => {
  const { title, text } = draftFields();
  const result = await api('preview', 'POST', { title, text });
  document.querySelector('iframe').srcdoc = result.html;
  $('viewer').showModal();
});
$('close').onclick = () => $('viewer').close();
$('cancel').onclick = () => $('confirm').close();
on('passwordForm', async () => {
  const name = $('customer').value;
  const action = customers.some(c => c.name === name) ? '비밀번호를 변경' : '고객 경로를 생성';
  if (!confirm('/' + name + '/ ' + action + '할까요?')) return;
  const password = $('password').value;
  $('password').value = '';
  await api('admin/customers/' + name, 'PUT', { password });
  await refreshList();
  $('logoClient').value = name;
  message('고객 경로와 비밀번호를 저장했습니다.');
}, 'submit');
on('logo', async () => {
  const file = $('logo').files[0];
  $('logo').value = '';
  if (!file) return;
  if (file.type !== 'image/png' || file.size > 250000) throw new Error('250 KB 이하 PNG 파일을 선택하세요.');
  const reader = new FileReader();
  const data = await new Promise((resolve, reject) => {
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  await logoChange(data);
}, 'change');
on('removeLogo', () => logoChange(null));
window.onbeforeunload = event => { if (dirty) event.preventDefault(); };
window.onpageshow = event => { if (event.persisted) location.reload(); };

run(async () => {
  baseUrl = await initialize();
  if (!baseUrl) return;
  me = await api('me');
  $('name').textContent = me.name;
  $('home').href = baseUrl;
  $('logout').hidden = false;
  await refreshList();
  $('app').hidden = false;
  show('list');
  const recovery = JSON.parse(sessionStorage.getItem('recovery'));
  sessionStorage.removeItem('recovery');
  if (recovery?.sub === me.sub) {
    edit(recovery);
    dirty = true;
    $('saved').textContent = '복구한 초안 / 저장 필요';
  }
});
