import { api } from './session.js';

export async function showLibrary(baseUrl) {
  const library = document.getElementById('customerLibrary');
  const search = document.getElementById('customerSearch');
  const filters = document.getElementById('customerFilters');
  const cards = document.getElementById('customerCards');
  const empty = document.getElementById('customerEmpty');
  const count = document.getElementById('customerCount');
  library.hidden = false;
  let groups;
  try {
    ({ groups } = await api('customer-library'));
  } catch (error) {
    if (error.status !== 403) throw error;
    empty.textContent = '이 계정으로 열람할 수 있는 고객 전용 자료가 없습니다.';
    groups = [];
  }

  function filter() {
    const selected = filters.querySelector('[aria-current]').value;
    const query = search.value.trim().toLowerCase();
    let visible = 0;
    for (const card of cards.children) {
      card.hidden = (selected && card.dataset.group !== selected) || !card.textContent.toLowerCase().includes(query);
      if (!card.hidden) visible++;
    }
    count.value = visible;
    empty.hidden = visible > 0;
  }

  function addFilter(value, label) {
    const button = document.createElement('button');
    button.value = value;
    button.textContent = label;
    if (!value) button.setAttribute('aria-current', 'true');
    button.onclick = () => {
      filters.querySelector('[aria-current]').removeAttribute('aria-current');
      button.setAttribute('aria-current', 'true');
      filter();
    };
    filters.append(button);
  }

  addFilter('', '전체');
  for (const { name, displayName, entries } of groups) {
    addFilter(name, displayName);
    for (const entry of entries) {
      const card = document.createElement('a');
      card.href = baseUrl + '/' + name + '/' + entry.slug + '/' + (!entry.entry || entry.entry === 'index.html' ? '' : entry.entry.split('/').map(encodeURIComponent).join('/'));
      card.target = '_blank';
      card.rel = 'noopener noreferrer';
      card.dataset.group = name;
      for (const [tag, text] of [['small', displayName], ['h2', entry.title + ' ↗'], ['p', entry.description]]) {
        if (!text) continue;
        const element = document.createElement(tag);
        element.textContent = text;
        card.append(element);
      }
      for (const tag of entry.tags || []) {
        const chip = document.createElement('span');
        chip.textContent = tag;
        card.append(chip);
      }
      cards.append(card);
    }
  }
  search.oninput = filter;
  search.hidden = filters.hidden = !groups.length;
  filter();
}
