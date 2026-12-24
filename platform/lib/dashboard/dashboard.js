import { deckSlug } from './deck-name.js';
import { isSilentMp4, motionLimit } from './motion.js';
import { showLibrary } from './customer-library.js';
import {
  sharedStorage, tabStorage, initialize, notifyHub, onAccountChange, retryLogin,
  logout, api, hasSession, cleanupDeletedDeck, uncertainDeletion,
} from './session.js';
import { importSlides } from './import.js';
import { passwordMessages, passwordProblem } from './password-rule.js';

const $ = id => document.getElementById(id);
let baseUrl, me, workspace, customers, revision, savedPathSlug, dirty = false;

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
    if (!me || !hasSession()) {
      if (dirty && me) tabStorage.setItem('recovery', JSON.stringify({ ...draftFields(), savedPathSlug, sub: me.sub }));
      dirty = false;
      hideRevealed();
      $('app').hidden = true;
      $('customerLibrary').hidden = true;
      $('logout').hidden = true;
      $('name').textContent = '';
      $('login').hidden = false;
    }
    if (page === 'mine' && me && $('app').hidden && $('login').hidden) $('retryLoad').hidden = false;
    message(error instanceof TypeError ? '연결을 확인하고 다시 시도하세요.' : error.message, true);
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
  for (const id of ['list', 'editor', 'history', 'customers', 'destination']) $(id).hidden = view !== id;
  $('tools').hidden = !!publishing || (!canReadCustomers() && view === 'list');
  $('library').setAttribute('aria-current', view !== 'customers');
  $('accounts').setAttribute('aria-current', view === 'customers');
  clearPasswordField();
  hideRevealed();
  window.scrollTo(0, 0);
}

// Same rule as the API: publishers (every signed-in account unless publisherGroup is set) and admins.
const canReadCustomers = () => !!(workspace?.canPublish || me?.isAdmin);
let revealTimer;
// Bumped whenever the shown password is cleared, so a view request that was in flight then is dropped on arrival.
let revealSeq = 0;
// From GET /customers; an older API without the flag lets everyone try.
let canViewPasswords = true;

function hideRevealed() {
  revealSeq++;
  clearTimeout(revealTimer);
  $('revealed').hidden = true;
  $('revealedPassword').textContent = '';
}

function showRevealed(name, password, note, autoHide = true) {
  hideRevealed();
  $('revealedFor').textContent = '/' + name + '/ 비밀번호';
  $('revealed').classList.toggle('unavailable', !password);
  $('revealedPassword').textContent = password;
  $('revealedNote').textContent = note;
  $('copyPassword').hidden = !password;
  $('revealed').hidden = false;
  if (password && autoHide) revealTimer = setTimeout(hideRevealed, 60000);
  $('revealed').scrollIntoView({ block: 'nearest' });
}

const passwordLabel = customer => !canViewPasswords ? '비밀번호 보기 권한 없음' :
  ({ stored: '비밀번호 보기', reset_required: '확인 불가, 재설정 필요' })[customer.password] ?? '비밀번호 상태 확인 불가';

async function revealPassword(name) {
  // Another customer's password must not stay up while this one loads or if it fails.
  hideRevealed();
  // Denied accounts get no request at all; the notice above the list says why.
  if (!canViewPasswords) return;
  const seq = revealSeq;
  let view;
  try {
    view = await api('customers/' + encodeURIComponent(name) + '/password');
  } catch (error) {
    if (error.code === 'password_view_denied') await refreshList().catch(() => {});
    if (seq !== revealSeq) return;
    throw error;
  }
  // A reset, logout, view change or another card since the request: this answer may be stale.
  if (seq !== revealSeq) return;
  if (view.status === 'available') {
    showRevealed(name, view.password, '마지막 변경 ' + new Date(view.updatedAt).toLocaleString('ko-KR') + ' / 60초 뒤 자동으로 숨깁니다.');
  } else {
    showRevealed(name, '', '확인 불가, 재설정 필요. ' +
      (me.isAdmin ? '아래에서 비밀번호를 재설정하면 다시 확인할 수 있습니다.' : '관리자에게 비밀번호 재설정을 요청하세요.'));
  }
}

function showPasswordError(text) {
  $('passwordError').textContent = text;
  $('passwordError').hidden = !text;
  if (text) $('password').setAttribute('aria-invalid', 'true');
  else $('password').removeAttribute('aria-invalid');
}

function showTypedPassword(visible) {
  $('password').type = visible ? 'text' : 'password';
  $('togglePassword').textContent = visible ? '숨기기' : '보기';
  $('togglePassword').setAttribute('aria-label', visible ? '비밀번호 숨기기' : '비밀번호 보기');
}

// Also masks the field again: form.reset() leaves the input type as it was.
function clearPasswordField() {
  $('password').value = '';
  showPasswordError('');
  showTypedPassword(false);
}

// Without an action the card is plain text, so keyboards and screen readers get no dead button.
function card(parent, label, title, detail, action, status = '') {
  const button = document.createElement(action ? 'button' : 'div');
  button.className = 'card';
  if (status) button.classList.add(status);
  for (const [tag, text] of [['small', label], ['h3', title], ['p', detail]]) {
    const el = document.createElement(tag);
    el.textContent = text;
    button.append(el);
  }
  if (action) button.onclick = () => run(action);
  $(parent).append(button);
}

const deckPath = (slug, customer) => baseUrl + '/' + (customer ? customer + '/' : '') + slug + '/';
const audience = customer => customer ? '고객 / ' + customer : '전체 공개';

function topicOptions(select, value, filter = false) {
  select.replaceChildren();
  if (filter) select.add(new Option('모든 게시 대상', '*'));
  select.add(new Option('공개 / 미분류', ''));
  for (const { name, id } of workspace.folders) select.add(new Option('공개 / ' + name, id));
  select.value = value;
}

async function newTopic() {
  const name = await ask('공개 폴더 이름 (최대 60자)\n폴더는 즉시 생성되며 자료를 게시하면 이름이 공개됩니다.', true);
  if (name === null) return;
  const topic = await api('folders', 'POST', { name });
  if (!workspace.folders.some(item => item.id === topic.id)) workspace.folders.push(topic);
  topicOptions($('topicFilter'), $('topicFilter').value, true);
  renderDecks();
  if (publishing) {
    publishing.topic = topic.id;
    renderBrowser();
  } else {
    message(topic.name + ' 폴더가 준비되었습니다. 게시한 자료를 열어 분류를 변경하세요.');
  }
}

on('newTopic', newTopic);
on('createTopic', newTopic);
$('topicFilter').onchange = renderDecks;

// Only a live deck has an address that opens. An unreleased one is made public from Remarp for Mac.
const isLive = deck => !!deck.headRev && !deck.takenDown && !deck.unreleased;

function renderDecks() {
  const filter = $('topicTools').hidden ? '*' : $('topicFilter').value;
  $('topicLink').hidden = !filter || filter === '*' || !workspace.decks.some(
    d => d.folderId === filter && !d.customer && isLive(d)
  );
  $('topicLink').href = baseUrl + '/?folder=' + encodeURIComponent(filter);
  $('decks').replaceChildren();
  $('managed').replaceChildren();
  for (const deck of workspace.decks) {
    if (filter !== '*' && (deck.customer || !deck.headRev || deck.takenDown || (deck.folderId ?? '') !== filter)) continue;
    const role = deck.owned ? '소유자' : deck.editable ? '편집자' : '관리자';
    const topic = workspace.folders?.find(item => item.id === deck.folderId);
    const scope = topic && !deck.customer ? '공개 / ' + topic.name : audience(deck.customer);
    const [state, status] = deck.takenDown ? ['게시 중단', 'withdrawn']
      : deck.unreleased ? ['비공개', 'pending']
      : deck.headRev ? [scope, 'published'] : ['게시 대기', 'pending'];
    card(deck.editable ? 'decks' : 'managed', role + ' / ' + state, deck.title,
      '/' + deck.slug + ' / 버전 ' + deck.headRev, () => historyView(deck.slug), status);
  }
  if (!$('decks').childElementCount) $('decks').textContent = '표시할 발표자료가 없습니다.';
  $('other').hidden = !$('managed').childElementCount;
}

async function refreshList() {
  const next = await api('workspace');
  const listing = next.canPublish || me.isAdmin ? await api('customers') : { customers: [] };
  customers = listing.customers;
  canViewPasswords = listing.canViewPasswords !== false;
  $('passwordViewNotice').hidden = canViewPasswords || !customers.length;
  workspace = next;
  renderCleanupRetries();
  clearMotion();
  for (const id of ['drafts', 'decks', 'managed', 'clients', 'logoClient']) $(id).replaceChildren();
  for (const draft of workspace.drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    card('drafts', '비공개 / ' + new Date(draft.updatedAt).toLocaleDateString('ko-KR'), draft.title,
      '/' + draft.slug, async () => edit(await api('drafts/' + draft.slug)));
  }
  $('topicTools').hidden = !workspace.canPublish || !workspace.folders;
  if (!$('topicTools').hidden) {
    const filter = $('topicFilter');
    topicOptions(filter, filter.selectedIndex < 0 ? '*' : filter.value, true);
    if (filter.selectedIndex < 0) filter.value = '*';
  }
  renderDecks();
  if (!$('drafts').childElementCount) $('drafts').textContent = '저장한 초안이 없습니다.';
  $('accounts').hidden = !canReadCustomers();
  $('publish').hidden = !workspace.canPublish;
  $('customerAdmin').hidden = !me.isAdmin;
  for (const customer of customers) {
    if (me.isAdmin) $('logoClient').add(new Option(customer.name, customer.name));
    // A denied non-admin has nothing to open, so the row is not presented as a button target.
    const state = canViewPasswords ? { stored: 'published', reset_required: 'pending' }[customer.password] ?? ''
      : me.isAdmin ? '' : 'locked';
    card('clients', passwordLabel(customer), '/' + customer.name + '/', '자료 ' + customer.decks + '개', state === 'locked' ? null : async () => {
      if (me.isAdmin) {
        clearMotion();
        $('customer').value = $('logoClient').value = customer.name;
        clearPasswordField();
      }
      await revealPassword(customer.name);
    }, state);
  }
  if (!customers.length) $('clients').textContent = me.isAdmin ? '첫 고객 경로를 등록하세요.' : '등록된 고객이 없습니다.';
  $('motion').disabled = $('logo').disabled = $('removeLogo').disabled = !customers.length;
}

// Browser prompts are suppressed in cross-origin frames.
function ask(text, withInput = false) {
  const dialog = $('question');
  const field = $('answer');
  $('questionText').textContent = text;
  field.hidden = !withInput;
  field.value = '';
  dialog.returnValue = '';
  $('yes').onclick = () => dialog.close('ok');
  $('no').onclick = () => dialog.close();
  field.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) dialog.close('ok');
  };
  return new Promise(resolve => {
    dialog.onclose = () => {
      const accepted = dialog.returnValue === 'ok';
      resolve(withInput ? (accepted ? field.value : null) : accepted);
    };
    dialog.showModal();
    (withInput ? field : $('no')).focus();
  });
}

function leaveEditor() {
  return !dirty || ask('저장하지 않은 변경 사항을 버릴까요?');
}

function edit(draft = {}) {
  revision = draft.revision || 0;
  dirty = !revision && !!draft.text;
  for (const field of ['slug', 'title', 'text', 'notes']) $(field).value = draft[field] || '';
  if (draft.publicPath || draft.deckName) $('slug').value = draft.publicPath || draft.deckName;
  savedPathSlug = draft.publicPath ? draft.slug : draft.savedPathSlug;
  $('slug').readOnly = !!revision && !savedPathSlug;
  pathHint();
  $('saved').textContent = revision ? '서버에 저장됨' : '저장 전';
  show('editor');
  $('title').focus();
}

function draftFields() {
  return { title: $('title').value.trim(), text: $('text').value, notes: $('notes').value, slug: $('slug').value, revision };
}

async function pathHint() {
  const value = $('slug').value;
  const parts = value.split('/');
  const hint = $('pathHint');
  hint.textContent = '한글, 대소문자, 공백, 기호를 사용할 수 있습니다. 공개 폴더는 폴더/덱으로 입력하세요.';
  if (!value) return;
  try {
    const slug = await deckSlug(parts.at(-1));
    if (value !== $('slug').value) return;
    if (parts.length > 2 || (parts.length === 2 && !parts[0].trim())) throw new Error('폴더/덱 한 단계로 입력하세요.');
    hint.textContent = '덱 주소 /' + slug + '/';
    if (parts.length === 2) hint.textContent += ' 새 폴더는 최종 게시 확인 후 생성됩니다.';
    if (savedPathSlug && slug !== savedPathSlug) hint.textContent += ' 덱 주소를 바꾸면 별도 초안으로 저장합니다.';
  } catch (error) {
    if (value === $('slug').value) hint.textContent = error.message;
  }
}

$('slug').addEventListener('input', pathHint);

async function publicationFields() {
  const draft = draftFields();
  const parts = draft.slug.split('/');
  if (parts.length > 1 || savedPathSlug) {
    if ((!workspace.canPublish && !savedPathSlug) || parts.length !== 2 || !parts[0].trim()) {
      throw new Error('새 공개 자료는 폴더/덱 한 단계로 입력하세요.');
    }
    draft.publicPath = draft.slug;
    draft.slug = await deckSlug(parts[1]);
    if (draft.slug !== savedPathSlug) draft.revision = 0;
  } else {
    draft.deckName = draft.slug.trim();
    draft.slug = await deckSlug(draft.deckName);
  }
  return draft;
}

async function save() {
  if (!$('draft').reportValidity()) return false;
  const draft = await publicationFields();
  const result = await api('drafts/' + draft.slug + (draft.publicPath ? '/path' : ''), 'PUT', draft);
  revision = result.revision;
  dirty = false;
  savedPathSlug = draft.publicPath ? draft.slug : undefined;
  $('slug').readOnly = !savedPathSlug;
  pathHint();
  $('saved').textContent = '서버에 저장됨 / ' + new Date(result.updatedAt).toLocaleTimeString('ko-KR');
  return true;
}

function canDelete(account, deck) {
  return !!account.sub && (account.isAdmin === true || deck.ownerSub === account.sub);
}

function confirmDeletion(deck, button) {
  const dialog = $('deleteDialog');
  $('deleteTitle').textContent = deck.title;
  $('deleteAddress').textContent = deckPath(deck.slug, deck.customer);
  $('deleteScope').textContent = '공개 범위 / ' + audience(deck.customer) +
    (deck.takenDown ? ' (게시 중단)' : deck.unreleased ? ' (비공개)' : '') + ' / 버전 ' + deck.headRev;
  $('cancelDelete').onclick = () => dialog.close();
  $('confirmDelete').onclick = () => {
    if (!dialog.open) return;
    dialog.close();
    run(() => deletePublished(deck, button));
  };
  dialog.showModal();
}

const pendingCleanup = new Map();

function saveCleanupRetries() {
  const key = 'cleanup:' + me.sub;
  try {
    if (pendingCleanup.size) tabStorage.setItem(key, JSON.stringify([...pendingCleanup]));
    else tabStorage.removeItem(key);
  } catch { /* Keep retries available in memory if tab storage is full. */ }
}

function renderCleanupRetries() {
  $('cleanupRetries').replaceChildren();
  for (const [slug, rev] of pendingCleanup) {
    const retry = document.createElement('button');
    retry.textContent = '/' + slug + ' / 버전 ' + rev + ' 삭제 상태 재확인 및 공유 주소와 목록 정리';
    retry.onclick = () => {
      if (retry.disabled || !retry.isConnected) return;
      retry.disabled = true;
      run(() => recoverDeletion(slug, rev));
    };
    $('cleanupRetries').append(retry);
  }
}

async function recoverDeletion(slug, rev) {
  message('삭제 상태와 공유 주소를 확인하고 있습니다…');
  pendingCleanup.set(slug, rev);
  saveCleanupRetries();
  let cleaned = false;
  let notice;
  try {
    cleaned = await cleanupDeletedDeck(me, slug, rev);
    // A timed-out request can commit after the first successful detail read.
    notice = cleaned ? '공유 주소와 목록 정리를 완료했습니다.'
      : '삭제 결과를 아직 확인할 수 없습니다. 잠시 후 게시 및 공동 편집에서 삭제 상태를 다시 확인하세요.';
  } catch (error) {
    if (!hasSession()) throw new Error('공유 주소와 목록 정리를 확인하지 못했습니다. 다시 로그인하세요.');
    notice = '공유 주소가 아직 열릴 수 있습니다. ';
    if (uncertainDeletion(error) || error instanceof TypeError || error.name === 'TimeoutError' ||
        [401, 404, 408, 429].includes(error.status)) {
      if (error.status === 404) notice += '정리 요청을 처리할 수 없습니다. ';
      notice += '잠시 후 게시 및 공동 편집에서 삭제 상태를 다시 확인하세요.';
    } else {
      pendingCleanup.delete(slug);
      notice += error.message + ' 관리자에게 문의하세요.';
    }
  }
  await showDeletionResult(slug, cleaned, notice);
}

async function deletePublished(deck, button) {
  const path = 'decks/' + deck.slug;
  const unknown = '삭제 결과를 확인할 수 없습니다. 목록과 게시 주소를 확인하세요.';
  let sent = false;
  let deleted = false;
  let notice;
  message('계정과 최신 버전을 확인하고 있습니다…');
  try {
    const account = await api('me');
    if (account.sub !== me.sub || account.isAdmin !== me.isAdmin) {
      location.reload();
      return;
    }
    const latest = await api(path);
    const fields = ['slug', 'ownerSub', 'headRev', 'headVid', 'title', 'customer', 'takenDown', 'unreleased', 'folderId', 'updatedAt'];
    if (!button.isConnected || $('history').hidden || !canDelete(account, latest) ||
        fields.some(key => latest[key] !== deck[key])) {
      throw new Error('자료 또는 권한이 변경되었습니다. 목록에서 다시 선택하세요.');
    }
    sent = true;
    message('발표자료를 삭제하고 있습니다…');
    await api(path + '?baseRev=' + deck.headRev, 'DELETE');
    deleted = true;
    notice = '「' + deck.title + '」 자료를 삭제했습니다.';
  } catch (error) {
    if (!hasSession()) throw new Error((sent ? unknown + ' ' : '') + '다시 로그인하세요.');
    if (sent && uncertainDeletion(error)) return recoverDeletion(deck.slug, deck.headRev);
    notice = error instanceof TypeError || error.name === 'TimeoutError'
      ? '연결 문제로 삭제를 시작하지 못했습니다.' : error.message;
  }
  await showDeletionResult(deck.slug, deleted, notice);
}

async function showDeletionResult(slug, deleted, notice) {
  if (deleted) pendingCleanup.delete(slug);
  saveCleanupRetries();
  try {
    await refreshList();
    if (deleted && workspace.decks.some(item => item.slug === slug)) {
      workspace.decks = workspace.decks.filter(item => item.slug !== slug);
      renderDecks();
    }
    show('list');
  } catch {
    $('app').hidden = true;
    throw new Error(notice + ' 목록을 다시 불러오세요.');
  }
  message(notice, !deleted);
  $('status').focus();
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
  if (isLive(deck)) $('deckActions').append(link);
  else if (deck.unreleased) {
    const note = document.createElement('span');
    note.textContent = '비공개 / 소유자, 편집자와 관리자만 봅니다. 공개는 소유자가 Remarp Mac 앱에서 합니다.';
    $('deckActions').append(note);
  }
  if (workspace.folders && workspace.canPublish && info?.editable && deck.headRev && !deck.customer && !deck.takenDown) {
    const select = document.createElement('select');
    select.setAttribute('aria-label', '공개 폴더');
    topicOptions(select, deck.folderId ?? '');
    if (select.selectedIndex < 0) select.add(new Option('공개 / ' + deck.folderName, deck.folderId, true, true));
    const move = document.createElement('button');
    move.textContent = '분류 변경';
    move.disabled = true;
    select.onchange = () => { move.disabled = select.value === (deck.folderId ?? ''); };
    move.onclick = () => run(async () => {
      if (!await ask(deck.title + ' → ' + select.selectedOptions[0].text + ' 변경할까요?')) {
        select.value = deck.folderId ?? '';
        move.disabled = true;
        return;
      }
      await api('decks/' + slug + '/folder', 'PUT', {
        folderId: select.value || null, folderRevision: deck.folderRevision ?? 0, baseRev: deck.headRev,
      });
      move.disabled = true;
      await refreshList();
      await historyView(slug);
      message('공개 폴더를 변경했습니다.');
    });
    $('deckActions').append(select, move);
  }
  if (me.isAdmin) {
    const toggle = document.createElement('button');
    toggle.textContent = deck.takenDown ? '게시 재개' : '게시 중단';
    toggle.onclick = () => run(async () => {
      if (!await ask(audience(deck.customer) + ' / ' + slug + ' ' + toggle.textContent + '할까요?')) return;
      await api('decks/' + slug + '/takedown', 'POST', { hidden: !deck.takenDown });
      await refreshList();
      await historyView(slug);
    });
    $('deckActions').append(toggle);
  }
  if (deck.slug === slug && Number.isSafeInteger(deck.headRev) && deck.headRev > 0 &&
      canDelete(me, deck) && (info?.owned || me.isAdmin)) {
    const remove = document.createElement('button');
    remove.className = 'danger';
    remove.textContent = '발표자료 삭제';
    remove.onclick = () => confirmDeletion(deck, remove);
    $('deckActions').append(remove);
  }
  for (const version of deck.versions.sort((a, b) => b.rev - a.rev)) {
    const row = document.createElement('div');
    row.className = 'row card';
    const date = document.createElement('span');
    const current = version.rev === deck.headRev;
    if (current) row.classList.add('current');
    date.textContent = (current ? '현재 / ' : '') + '버전 ' + version.rev + ' / ' + new Date(version.createdAt).toLocaleString('ko-KR');
    row.append(date);
    if (!current && workspace.canPublish && info.editable && !deck.takenDown) {
      const restore = document.createElement('button');
      restore.textContent = '새 버전으로 복원';
      restore.onclick = () => beginPublish(slug, version.rev, deck);
      row.append(restore);
    }
    $('versions').append(row);
  }
  show('history');
}

let publishing;

function beginPublish(slug, rev, source) {
  const deck = source || workspace.decks.find(item => item.slug === slug);
  publishing = { slug, rev, source, topic: deck?.folderId ?? '', folder: deck ? deck.customer ?? null : undefined };
  $('filter').value = '';
  renderBrowser();
}

function renderFolders() {
  const query = $('filter').value.trim().toLowerCase();
  const folders = $('folders');
  folders.replaceChildren();
  for (const { name } of customers) {
    if (!name.includes(query)) continue;
    const button = document.createElement('button');
    button.className = 'folder';
    button.textContent = name;
    button.onclick = () => openFolder(name);
    folders.append(button);
  }
  if (!folders.childElementCount) {
    folders.textContent = customers.length ? '검색 결과가 없습니다.' :
      me.isAdmin ? '고객 설정에서 첫 고객을 추가하세요.' : '등록된 고객이 없습니다. 관리자에게 추가를 요청하세요.';
  }
}

function openFolder(folder) {
  publishing.folder = folder;
  renderBrowser();
}

function renderBrowser() {
  const { slug, folder, rev } = publishing;
  const info = workspace.decks.find(item => item.slug === slug);
  const existing = publishing.source || info;
  const root = folder === undefined;
  show('destination');
  $('confirmation').hidden = true;
  $('browser').hidden = false;
  $('operation').textContent = rev ? '버전 ' + rev + ' 복원' : existing ? '기존 자료 갱신' : '새 자료 게시';
  $('draftSummary').textContent = (rev ? existing?.title || slug : $('title').value) + ' /' + slug + '/';
  $('crumbs').textContent = root ? '전체 폴더' : '전체 폴더 / ' + audience(folder);
  $('back').hidden = root || !!rev;
  $('settings').hidden = !me.isAdmin || !!rev;
  $('rootFolders').hidden = !root;
  $('contents').hidden = root;
  if (root) {
    renderFolders();
    return;
  }

  $('topicChoice').hidden = folder !== null || !workspace.folders || !!rev;
  if (existing?.customer) $('topicChoice').hidden = true;
  if (!$('topicChoice').hidden) topicOptions($('publishTopic'), publishing.topic);
  let blocked = '';
  if (!workspace.canPublish || (existing && !info?.editable)) blocked = '게시 권한이 없습니다.';
  else if (!$('topicChoice').hidden && $('publishTopic').selectedIndex < 0) blocked = '폴더 목록을 새로고침하세요.';
  else if (info?.takenDown || existing?.takenDown) blocked = '게시 중단된 자료입니다.';
  else if (rev && info.headRev !== existing.headRev) blocked = '버전이 변경되었습니다. 버전 기록을 다시 열어 주세요.';
  else if (publishing.refreshFailed) blocked = '목록을 다시 불러오세요.';
  else if (existing && (existing.customer ?? null) !== folder) {
    blocked = '기존 경로는 ' + audience(existing.customer) + '에서만 갱신할 수 있습니다.';
  } else if (folder !== null && !customers.some(c => c.name === folder)) {
    blocked = '고객을 찾을 수 없습니다. 목록을 새로고침하세요.';
  } else if (!existing && customers.some(c => c.name === slug)) {
    blocked = '고객과 같은 게시 경로입니다. 다른 경로의 초안을 사용하세요.';
  }
  $('constraint').textContent = blocked || (existing ?
    '기존 경로와 공개 범위는 변경할 수 없습니다.' : '이 폴더에 새 자료를 게시합니다.');
  $('review').disabled = !!blocked;
  $('review').onclick = blocked ? null : () => confirmPublish(slug, folder, existing, rev);

  const entries = $('entries');
  entries.replaceChildren();
  if (publishing.refreshFailed) return;
  for (const deck of workspace.decks) {
    if ((deck.customer ?? null) !== folder) continue;
    if (!$('topicChoice').hidden && (deck.folderId ?? '') !== publishing.topic) continue;
    const live = isLive(deck);
    const row = document.createElement(live ? 'a' : 'p');
    if (live) {
      row.href = deckPath(deck.slug, folder);
      row.target = '_blank';
      row.rel = 'noopener noreferrer';
    }
    const state = deck.takenDown ? '게시 중단' : deck.unreleased ? '비공개' : live ? '버전 ' + deck.headRev + ' ↗' : '게시 대기';
    row.textContent = (deck.slug === slug ? '갱신 대상 / ' : '') + deck.title + ' / ' + deck.slug + ' / ' + state;
    entries.append(row);
  }
  if (!entries.childElementCount) entries.textContent = '표시할 발표자료가 없습니다.';
}

function confirmPublish(slug, customer, existing, rev) {
  $('browser').hidden = true;
  $('confirmation').hidden = false;
  $('scope').textContent = $('topicChoice').hidden ? audience(customer) : $('publishTopic').selectedOptions[0].text;
  $('path').textContent = deckPath(slug, customer);
  $('warning').textContent = (existing?.unreleased ? '비공개 자료입니다. 소유자가 공개하기 전에는 주소가 열리지 않습니다.'
    : customer ? '고객 비밀번호로 열람합니다.' : '누구나 열람할 수 있습니다.') +
    (existing ? ' 기존 자료 “' + existing.title + '” 전체를 새 버전으로 교체합니다.' : '');
  const path = rev ? 'decks/' + slug + '/restore' : 'drafts/' + slug + '/publish';
  const request = { customer, rev, revision, baseRev: existing?.headRev || 0, requestId: crypto.randomUUID() };
  // Refused when the owner released the deck after this page was read.
  if (existing?.unreleased) request.unreleased = true;
  if (!$('topicChoice').hidden && (existing?.folderId ?? '') !== publishing.topic) {
    request.folderId = publishing.topic || null;
    request.folderRevision = existing?.folderRevision ?? 0;
  }
  $('accept').textContent = rev ? '확인 후 복원' : existing ? '확인 후 갱신' : '확인 후 게시';
  bindPublish(slug, path, request);
}

function usePublishedSlug(slug) {
  savedPathSlug = undefined;
  $('slug').value = $('slug').value.split('/')[1]?.trim() || slug;
  $('slug').readOnly = true;
  pathHint();
}

async function confirmPublicPath({ slug, publicPath }) {
  const plan = await api('drafts/' + slug + '/path-preview', 'POST', { revision });
  if (plan.slug === slug && plan.alreadyPublished === true) {
    usePublishedSlug(slug);
    await historyView(slug);
    message('이미 게시된 자료입니다. 버전 기록을 확인하세요.');
    return;
  }
  if (plan.slug !== slug || plan.publicPath !== publicPath || !plan.folder?.id ||
      !plan.folder.name || !plan.requestId || typeof plan.create !== 'boolean') {
    throw new Error('공개 경로를 확인하지 못했습니다. 초안을 다시 열어 주세요.');
  }
  publishing = { slug, publicPath };
  show('destination');
  $('operation').textContent = '새 자료 게시';
  $('draftSummary').textContent = $('title').value + ' / ' + publicPath;
  $('browser').hidden = true;
  $('confirmation').hidden = false;
  $('scope').textContent = '전체 공개 / ' + plan.folder.name + (plan.create ? ' (새 폴더 생성)' : ' (기존 폴더 사용)');
  $('path').textContent = deckPath(slug);
  const renamed = publicPath.split('/')[1] !== slug;
  $('warning').textContent = (renamed ? '입력한 이름에서 위 게시 주소를 만들었습니다. ' : '') +
    '누구나 열람할 수 있습니다. 폴더 이름은 덱 주소에 포함되지 않습니다.';
  $('accept').textContent = plan.create ? '폴더 만들고 게시' : '확인 후 게시';
  bindPublish(slug, 'drafts/' + slug + '/publish-path', {
    publicPath, expectedId: plan.folder.id, create: plan.create,
    customer: null, revision, baseRev: 0, requestId: plan.requestId,
  });
}

function bindPublish(slug, path, request) {
  $('accept').onclick = () => run(async () => {
    const result = await api(path, 'POST', request);
    if (publishing.publicPath) usePublishedSlug(slug);
    endPublish();
    try {
      await refreshList();
      await historyView(slug);
      message('버전 ' + result.rev + ' 게시 완료');
    } catch {
      throw new Error('버전 ' + result.rev + ' 게시 완료. 내 발표자료에서 목록을 다시 불러오세요.');
    }
  });
  window.scrollTo(0, 0);
  $('change').focus();
}

function endPublish() {
  const view = publishing.rev ? 'history' : 'editor';
  publishing = undefined;
  $('returnToBrowser').hidden = true;
  show(view);
}

async function reloadBrowser() {
  publishing.refreshFailed = true;
  renderBrowser();
  await refreshList();
  publishing.refreshFailed = false;
  publishing.topic = workspace.decks.find(d => d.slug === publishing.slug)?.folderId ?? '';
  renderBrowser();
}

$('publishTopic').onchange = () => {
  publishing.topic = $('publishTopic').value;
  renderBrowser();
};
$('filter').oninput = renderFolders;
$('publicFolder').onclick = () => openFolder(null);
$('back').onclick = () => openFolder(undefined);
on('change', () => publishing.publicPath ? endPublish() : renderBrowser());
on('cancel', endPublish);
on('reload', reloadBrowser);
on('settings', () => {
  $('passwordForm').reset();
  clearPasswordField();
  $('returnToBrowser').hidden = false;
  show('customers');
  requestAnimationFrame(() => $('customer').focus());
});
on('returnToBrowser', async () => {
  await reloadBrowser();
  requestAnimationFrame(() => $('settings').focus());
});

async function logoChange(logo) {
  const customer = $('logoClient').value;
  if (!customer || !await ask('/' + customer + '/ 로고를 ' + (logo ? '변경' : '삭제') + '할까요?')) return;
  await api('admin/customers/' + customer + '/logo', 'PUT', { logo });
  clearMotion();
  message(logo ? '고객 로고를 저장했습니다.' : '고객 로고를 삭제했습니다.');
}

on('login', () => {
  if (page === 'auth' || page === 'signin') retryLogin();
  else notifyHub('retry');
});
on('logout', async () => {
  if (!await leaveEditor()) return;
  dirty = false;
  hideRevealed();
  $('app').hidden = true;
  me = null;
  await logout();
});
on('library', async () => {
  if (!await leaveEditor()) return;
  await refreshList();
  dirty = false;
  show('list');
});
on('accounts', async () => {
  if (!await leaveEditor()) return;
  dirty = false;
  show('customers');
});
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
  if ((dirty || !revision) && !await save()) return;
  await refreshList();
  if (!workspace.canPublish) throw new Error('게시 권한이 없습니다.');
  const draft = await publicationFields();
  if (draft.publicPath) return confirmPublicPath(draft);
  beginPublish(draft.slug);
});
on('preview', async () => {
  const { title, text } = draftFields();
  const result = await api('preview', 'POST', { title, text });
  document.querySelector('iframe').srcdoc = result.html;
  $('viewer').showModal();
});
$('close').onclick = () => $('viewer').close();
// The API still set the password when a later step failed; these say what is left to do.
const STEP_WARNINGS = {
  logo_not_cleared: '이전 로고를 지우지 못했습니다. 로고 삭제를 다시 눌러 주세요.',
  catalog_not_published: '고객 자료 목록을 게시하지 못했습니다. 다음 고객 변경이나 덱 게시 때 다시 게시됩니다.',
};
const stepWarnings = (warnings) => (Array.isArray(warnings) ? warnings : [])
  .map(w => ' ' + (STEP_WARNINGS[w] || '일부 후속 작업이 실패했습니다(' + w + ').')).join('');
// A typed password is the default: customer pages hold only a logo and decks, and the customer must retype it.
async function savePassword(generate) {
  const name = $('customer').value;
  const typed = generate ? '' : $('password').value;
  const problem = !generate && passwordProblem(typed);
  if (problem) {
    showPasswordError(passwordMessages[problem]);
    // Not inside run(): the app is inert until the action returns.
    requestAnimationFrame(() => $('password').focus());
    return;
  }
  showPasswordError('');
  if (publishing && name === publishing.slug) throw new Error('초안 게시 경로와 다른 고객 경로를 입력하세요.');
  const known = customers.some(c => c.name === name);
  const latest = await api('customers');
  if (latest.customers.some(c => c.name === name) !== known) {
    await refreshList();
    throw new Error('고객 목록이 변경되었습니다. 경로를 다시 확인하세요.');
  }
  const action = known ? '비밀번호를 재설정' : '고객 경로를 생성';
  const warning = (generate ? ' 비밀번호는 자동으로 생성됩니다.' : '') + (known ? ' 지금 비밀번호로는 더 이상 열람할 수 없습니다.' : '');
  if (!await ask('/' + name + '/ ' + action + '할까요?' + warning)) return;
  // create keeps a stale list from silently replacing a customer someone else just added.
  const body = generate ? { generate: true } : { password: typed };
  if (!known) body.create = true;
  clearPasswordField();
  // Whatever was shown is about to stop opening the gate.
  hideRevealed();
  let result;
  try {
    result = await api('admin/customers/' + name, 'PUT', body);
  } catch (error) {
    // Rejected before anything changed: keep the value so the admin can fix it in place.
    if (Object.hasOwn(passwordMessages, error.code ?? '')) {
      $('password').value = typed;
      showPasswordError(error.message);
      requestAnimationFrame(() => $('password').focus());
      return;
    }
    // These leave the customer in the KVS, so the list must show it before the admin follows the message.
    if (!['customer_exists', 'route_taken', 'password_not_stored'].includes(error.code)) throw error;
    await refreshList().catch(() => {});
    if (error.body?.password) {
      showRevealed(name, error.body.password, '고객 경로에는 이 비밀번호가 적용됐지만 확인용 사본을 저장하지 못했습니다. 지금 복사해 두고 비밀번호를 다시 재설정하세요.', false);
    }
    error.message += stepWarnings(error.body?.warnings);
    throw error;
  }
  // An admin on the view deny list gets the new password here but cannot open it again later.
  if (result.password) {
    if (canViewPasswords) showRevealed(name, result.password, '새 비밀번호입니다. 고객에게 전달하세요. 고객 목록에서 다시 확인할 수 있습니다.');
    else showRevealed(name, result.password, '새 비밀번호입니다. 이 계정은 나중에 다시 볼 수 없으니 지금 복사해 고객에게 전달하세요.', false);
  }
  try {
    await refreshList();
  } catch {
    throw new Error('고객 저장 완료. 목록을 새로고침하세요.');
  }
  $('logoClient').value = name;
  message((known ? '비밀번호를 재설정했습니다.' : '고객 경로를 만들었습니다.') + stepWarnings(result.warnings));
}
on('passwordForm', () => savePassword(false), 'submit');
// Skips the password field's checks but not the customer path's.
$('generatePassword').addEventListener('click', () => {
  if ($('customer').reportValidity()) run(() => savePassword(true));
});
$('togglePassword').onclick = () => showTypedPassword($('password').type === 'password');
$('password').oninput = () => showPasswordError('');
on('copyPassword', async () => {
  await navigator.clipboard.writeText($('revealedPassword').textContent);
  message('비밀번호를 복사했습니다.');
});
on('hidePassword', hideRevealed);
function clearMotion() {
  $('motionPreview').hidden = true;
  const video = $('previewVideo');
  if (video.hasAttribute('src')) {
    video.removeAttribute('src');
    video.load();
  }
  $('poster').removeAttribute('src');
}

function readData(file) {
  const reader = new FileReader();
  return new Promise((resolve, reject) => {
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function capturePoster(video, src) {
  let timer;
  await new Promise((resolve, reject) => {
    const fail = () => reject(new Error('영상을 읽을 수 없습니다. 재생 가능한 MP4를 선택하세요.'));
    timer = setTimeout(fail, 10000);
    video.onerror = fail;
    video.onloadedmetadata = () => {
      if (!Number.isFinite(video.duration) || video.duration <= 0) return fail();
      video.currentTime = Math.max(0, video.duration - 0.001);
    };
    video.onseeked = resolve;
    video.src = src;
    video.load();
  }).finally(() => {
    clearTimeout(timer);
    video.onerror = video.onloadedmetadata = video.onseeked = null;
  });
  const poster = currentFrame(video);
  video.currentTime = 0;
  return poster;
}

function currentFrame(video) {
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 400 / video.videoWidth, 144 / video.videoHeight);
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

on('logoClient', clearMotion, 'change');
on('cancelMotion', clearMotion);
on('motion', async () => {
  const file = $('motion').files[0];
  $('motion').value = '';
  if (!file) return;
  clearMotion();
  if (file.type !== 'video/mp4' || file.size > motionLimit || !isSilentMp4(new Uint8Array(await file.arrayBuffer()))) {
    throw new Error('오디오 트랙이 없는 2 MB 이하 MP4(H.264 또는 VP9)를 선택하세요.');
  }
  try {
    $('poster').src = await capturePoster($('previewVideo'), await readData(file));
    $('motionTime').max = $('previewVideo').duration;
    $('motionTime').value = 0;
    $('motionPreview').hidden = false;
  } catch (error) {
    clearMotion();
    throw error;
  }
}, 'change');
const preview = $('previewVideo');
on('playMotion', async () => {
  if (preview.paused) await preview.play();
  else preview.pause();
});
preview.onplay = () => { $('playMotion').textContent = '일시 정지'; };
preview.onpause = preview.onemptied = () => { $('playMotion').textContent = '재생'; };
preview.ontimeupdate = () => { $('motionTime').value = preview.currentTime; };
$('motionTime').oninput = () => {
  preview.pause();
  preview.currentTime = $('motionTime').valueAsNumber;
};
on('selectPoster', () => {
  const video = $('previewVideo');
  video.pause();
  if (video.readyState < 2 || video.seeking) throw new Error('영상이 준비되면 다시 선택하세요.');
  $('poster').src = currentFrame(video);
  message('선택한 장면을 정적 로고 미리보기에 반영했습니다.');
});
on('saveMotion', () => {
  if (!$('motionPreview').hidden) return logoChange({ video: $('previewVideo').src, poster: $('poster').src });
});
on('logo', async () => {
  const file = $('logo').files[0];
  $('logo').value = '';
  if (!file) return;
  if (file.type !== 'image/png' || file.size > 250000) throw new Error('250 KB 이하 PNG 파일을 선택하세요.');
  await logoChange(await readData(file));
}, 'change');
on('removeLogo', () => logoChange(null));
onAccountChange(() => {
  if (!me || hasSession()) return;
  if (dirty) tabStorage.setItem('recovery', JSON.stringify({ ...draftFields(), savedPathSlug, sub: me.sub }));
  dirty = false;
  const switched = sharedStorage.getItem('remarp.session.v1');
  if (!switched) notifyHub('session', null);
  notifyHub(switched ? 'retry' : 'reload');
});
window.onbeforeunload = event => { if (dirty) event.preventDefault(); };
window.onpageshow = event => { if (event.persisted) location.reload(); };

const params = new URLSearchParams(location.hash.slice(1));
const page = params.get('page');
let openCustomers;
run(async () => {
  if (window.top === window) {
    const { baseUrl } = await (await fetch('/web.json', { cache: 'no-store' })).json();
    location.replace(baseUrl + '/hub/mine/' + (location.hash === '#customers' ? '#customers' : ''));
    return;
  }
  const start = await initialize({
    page, manage: params.has('manage'), logout: params.has('logout'), returnTo: params.get('returnTo'),
  });
  if (!start) return;
  baseUrl = start.baseUrl;
  openCustomers = start.openCustomers;
  me = await api('me');
  $('home').href = $('public').href = baseUrl + '/';
  $('customersLink').href = baseUrl + '/hub/customers/';
  $('mine').href = $('name').href = baseUrl + '/hub/mine/';
  $('name').textContent = (me.name || '발표자') + ' (로그인됨)';
  $('name').title = '내 발표자료';
  $('logout').hidden = false;
  $(page === 'customers' ? 'customersLink' : 'mine').setAttribute('aria-current', 'page');
  document.querySelector('header').hidden = false;
  if (page === 'customers') return showLibrary(baseUrl);
  if (params.has('logout') && await ask('로그아웃할까요?')) {
    me = null;
    return logout();
  }
  try {
    for (const [slug, rev] of JSON.parse(tabStorage.getItem('cleanup:' + me.sub) || '[]')) {
      if (typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{1,62}$/.test(slug) &&
          Number.isSafeInteger(rev) && rev > 0) pendingCleanup.set(slug, rev);
    }
  } catch { /* Ignore an unreadable tab-local retry list. */ }
  await loadDashboard();
});

on('retryLoad', loadDashboard);
async function loadDashboard() {
  $('retryLoad').hidden = true;
  await refreshList();
  $('app').hidden = false;
  show(openCustomers && canReadCustomers() ? 'customers' : 'list');
  if (openCustomers && !canReadCustomers()) message('고객 목록을 볼 권한이 없습니다.', true);
  const recovery = JSON.parse(tabStorage.getItem('recovery'));
  tabStorage.removeItem('recovery');
  if (recovery?.sub === me.sub) {
    edit(recovery);
    dirty = true;
    $('saved').textContent = '복구한 초안 / 저장 필요';
  }
}
