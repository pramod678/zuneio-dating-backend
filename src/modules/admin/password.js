/**
 * Staff password policy: length over complexity (NIST SP 800-63B), no obvious words and no
 * part of the account's own email. Returns a message describing the problem, or null.
 */
const COMMON = ['password', 'passw0rd', 'zuneio', 'admin', 'welcome', 'qwerty', 'letmein', '123456', 'iloveyou', 'changeme'];

export function passwordProblem(password, email = '') {
  if (password.length < 12) return 'Use at least 12 characters';
  if (password.length > 200) return 'Use at most 200 characters';
  if (new Set(password).size < 5) return 'Use a less repetitive password';
  const lower = password.toLowerCase();
  if (COMMON.some((w) => lower.includes(w))) return 'Avoid common words such as "password" or "admin"';
  const local = email.split('@')[0]?.toLowerCase() ?? '';
  if (local.length >= 3 && lower.includes(local)) return 'Do not include your email address';
  return null;
}
