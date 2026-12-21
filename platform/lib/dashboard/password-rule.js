// Same rule as putCustomer in api/src/customers.ts; test/customers.test.ts checks that both agree.
// Counted in code points without edge whitespace, but the password is sent exactly as typed.
export const passwordMessages = {
  weak_password: '비밀번호는 앞뒤 공백을 빼고 8자 이상 입력하세요.',
  password_too_long: '비밀번호는 128자까지 입력할 수 있습니다.',
};

export function passwordProblem(password) {
  if ([...password.trim()].length < 8) return 'weak_password';
  if (password.length > 128) return 'password_too_long';
  return null;
}
