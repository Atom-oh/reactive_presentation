// The API and the CDN share an ASCII namespace. Keep valid links stable and
// disambiguate case, punctuation and Unicode before the user confirms the URL.
export async function deckSlug(raw) {
  const name = raw.trim().normalize('NFC');
  if (!name || name.length > 256 || /[\/\\\p{Cc}]/u.test(name) || name === '.' || name === '..') {
    throw new Error('덱 이름을 입력하세요. /는 공개 폴더 구분에만 사용할 수 있습니다.');
  }
  const legacy = name.replaceAll('_', '-');
  if (/^[a-z0-9][a-z0-9-]{1,62}$/.test(legacy)) return legacy;
  const stem = name.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase().slice(0, 38).replace(/^-|-$/g, '');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(name));
  const suffix = Array.from(new Uint8Array(digest, 0, 12), n => n.toString(16).padStart(2, '0')).join('');
  return (stem || 'deck') + '-' + suffix;
}
