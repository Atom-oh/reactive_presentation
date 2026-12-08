"""Client side of Cognito's USER_SRP_AUTH (SRP-6a over the RFC 5054 3072-bit group)."""
from __future__ import annotations

import base64
import datetime
import hashlib
import hmac
import secrets

N = int(
    'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DD'
    'EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED'
    'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F'
    '83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B'
    'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA0510'
    '15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7'
    'ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C'
    'BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF',
    16,
)
G = 2
INFO = b'Caldera Derived Key'

_DAYS = ('Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun')
_MONTHS = ('Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec')


def pad(n: int) -> bytes:
    """Big-endian bytes, with a leading 0x00 when the top bit is set (Cognito's padHex)."""
    raw = n.to_bytes(max(1, (n.bit_length() + 7) // 8), 'big')
    return b'\x00' + raw if raw[0] & 0x80 else raw


def _h(data: bytes) -> int:
    return int.from_bytes(hashlib.sha256(data).digest(), 'big')


K = _h(pad(N) + pad(G))


def timestamp(now: datetime.datetime) -> str:
    """`Fri Dec 4 07:05:09 UTC 2026`: English names, unpadded day, independent of locale."""
    t = now.astimezone(datetime.timezone.utc)
    return '%s %s %d %02d:%02d:%02d UTC %d' % (
        _DAYS[t.weekday()], _MONTHS[t.month - 1], t.day, t.hour, t.minute, t.second, t.year)


class SrpClient:
    def __init__(self, pool_id: str, client_id: str, *, small_a: int | None = None):
        self.pool_name = pool_id.split('_', 1)[1]
        self.client_id = client_id
        # 128 random bytes is far below N, so no reduction is needed.
        self._a = small_a if small_a is not None else int.from_bytes(secrets.token_bytes(128), 'big')
        self._A = pow(G, self._a, N)
        if self._A % N == 0:
            raise ValueError('SRP: A mod N is 0')

    def start(self, username: str) -> dict:
        """AuthParameters for InitiateAuth USER_SRP_AUTH."""
        return {'USERNAME': username, 'SRP_A': format(self._A, 'x')}

    def answer(self, challenge_params: dict, password: str, now: datetime.datetime) -> dict:
        """ChallengeResponses for the PASSWORD_VERIFIER challenge."""
        user_id = challenge_params['USER_ID_FOR_SRP']
        B = int(challenge_params['SRP_B'], 16)
        salt = int(challenge_params['SALT'], 16)
        if B % N == 0:
            raise ValueError('SRP: B mod N is 0')
        u = _h(pad(self._A) + pad(B))
        if u == 0:
            raise ValueError('SRP: u is 0')
        inner = hashlib.sha256((self.pool_name + user_id + ':' + password).encode('utf-8')).digest()
        x = _h(pad(salt) + inner)
        S = pow(B - K * pow(G, x, N), self._a + u * x, N)
        key = _hkdf(pad(S), pad(u))
        secret_block = challenge_params['SECRET_BLOCK']
        ts = timestamp(now)
        msg = (self.pool_name.encode('utf-8') + user_id.encode('utf-8')
               + base64.b64decode(secret_block) + ts.encode('utf-8'))
        return {
            'PASSWORD_CLAIM_SIGNATURE': base64.b64encode(hmac.new(key, msg, hashlib.sha256).digest()).decode(),
            'PASSWORD_CLAIM_SECRET_BLOCK': secret_block,
            'TIMESTAMP': ts,
            'USERNAME': user_id,
        }


def _hkdf(ikm: bytes, salt: bytes) -> bytes:
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    return hmac.new(prk, INFO + b'\x01', hashlib.sha256).digest()[:16]
