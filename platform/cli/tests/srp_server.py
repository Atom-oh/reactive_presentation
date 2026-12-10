"""Test-only Cognito SRP server, written in the reference library's hex-string style.

Deliberately shares no helpers with remarp_cli.srp so a padding or hashing slip on
one side shows up as a mismatch.
"""
import base64
import hashlib
import hmac

N_HEX = (
    'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DD'
    'EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED'
    'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F'
    '83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B'
    'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA0510'
    '15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7'
    'ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C'
    'BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF'
)
N = int(N_HEX, 16)
G = 2


def pad_hex(n):
    h = format(n, 'x')
    if len(h) % 2:
        return '0' + h
    return '00' + h if h[0] in '89abcdef' else h


def hex_hash(hex_str):
    return hashlib.sha256(bytes.fromhex(hex_str)).hexdigest()


K = int(hex_hash(pad_hex(N) + pad_hex(G)), 16)


def seeded_int(seed, nbytes):
    out = b''
    i = 0
    while len(out) < nbytes:
        out += hashlib.sha256(('%s/%d' % (seed, i)).encode()).digest()
        i += 1
    return int.from_bytes(out[:nbytes], 'big')


class FakeSrpServer:
    def __init__(self, pool_id, user_id, password, salt_hex, b):
        self.pool_name = pool_id.split('_', 1)[1]
        self.user_id = user_id
        self.salt_hex = salt_hex
        self.b = b
        up_hash = hashlib.sha256((self.pool_name + user_id + ':' + password).encode()).hexdigest()
        x = int(hex_hash(pad_hex(int(salt_hex, 16)) + up_hash), 16)
        self.v = pow(G, x, N)
        self.B = (K * self.v + pow(G, b, N)) % N

    def challenge(self, secret_block_b64):
        return {
            'SALT': self.salt_hex,
            'SRP_B': format(self.B, 'x'),
            'SECRET_BLOCK': secret_block_b64,
            'USER_ID_FOR_SRP': self.user_id,
            'USERNAME': self.user_id,
        }

    def values(self, A):
        """Returns (u, S, key) the server derives for the client's A."""
        u = int(hex_hash(pad_hex(A) + pad_hex(self.B)), 16)
        S = pow(A * pow(self.v, u, N), self.b, N)
        prk = hmac.new(bytes.fromhex(pad_hex(u)), bytes.fromhex(pad_hex(S)), hashlib.sha256).digest()
        key = hmac.new(prk, b'Caldera Derived Key\x01', hashlib.sha256).digest()[:16]
        return u, S, key

    def signature(self, A, secret_block_b64, timestamp):
        _, _, key = self.values(A)
        msg = (self.pool_name.encode() + self.user_id.encode()
               + base64.b64decode(secret_block_b64) + timestamp.encode())
        return base64.b64encode(hmac.new(key, msg, hashlib.sha256).digest()).decode()

    def verify(self, srp_a_hex, responses):
        A = int(srp_a_hex, 16)
        want = self.signature(A, responses['PASSWORD_CLAIM_SECRET_BLOCK'], responses['TIMESTAMP'])
        return hmac.compare_digest(want, responses['PASSWORD_CLAIM_SIGNATURE'])
