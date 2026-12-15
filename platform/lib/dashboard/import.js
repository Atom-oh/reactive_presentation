// Template content has no browsing context. Never attach imported nodes to the document.
function inert(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const root = template.content;
  root.querySelectorAll('script,style,iframe,object,embed,aside,template,[hidden],[data-notes],[data-rp-notes],.notes,.rp-notes,.speaker-notes,.presenter-notes')
    .forEach(node => node.remove());
  return root;
}

function lines(root) {
  return Array.from(root.querySelectorAll('h1,h2,h3,h4,p,li,pre'), node => node.textContent.trim())
    .filter(Boolean).join('\n');
}

export async function importSlides(file) {
  if (file.size > 5_000_000) throw new Error('5 MB 이하 파일을 선택하세요.');
  const raw = await file.text();
  const draft = { title: file.name.replace(/\.[^.]+$/, ''), text: '', notes: '' };
  if (/\.txt$/i.test(file.name)) draft.text = raw;
  if (/\.html?$/i.test(file.name)) {
    const root = inert(raw);
    let slides = [...root.querySelectorAll('.slide,.rp-slide,[data-slide],[data-rp-slide]')];
    if (!slides.length) slides = [...root.querySelectorAll('section')];
    draft.text = (slides.length ? slides : [root]).map(lines).filter(Boolean).join('\n---\n');
  }
  if (/\.json$/i.test(file.name)) {
    const data = JSON.parse(raw);
    const slides = Array.isArray(data) ? data : data.slides;
    if (typeof data.title === 'string') draft.title = data.title;
    if (Array.isArray(slides)) {
      draft.text = slides.map(slide => {
        const content = [slide.title, slide.subtitle, slide.text, slide.body, slide.content, slide.html];
        return content.filter(value => typeof value === 'string').map(value => inert(value).textContent.trim())
          .filter(Boolean).join('\n');
      }).filter(Boolean).join('\n---\n');
      draft.notes = slides.map((slide, index) =>
        typeof slide.notes === 'string' && slide.notes ? `${index + 1}. ${slide.notes}` : '').filter(Boolean).join('\n');
    }
  }
  if (!draft.text.trim()) throw new Error('가져올 슬라이드 텍스트가 없습니다. TXT, slides.json 또는 HTML을 선택하세요.');
  return draft;
}
