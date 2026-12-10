import base64
import datetime
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from remarp_cli import srp  # noqa: E402
from srp_server import N, FakeSrpServer, pad_hex, seeded_int  # noqa: E402

POOL_ID = 'ap-northeast-2_TestPool1'
USER_ID = '3c1f7e52-0000-4000-8000-000000000001'
PASSWORD = 'Corr3ct-Horse!'
SECRET_BLOCK = base64.b64encode(bytes(range(64))).decode()
NOW = datetime.datetime(2026, 12, 4, 7, 5, 9, tzinfo=datetime.timezone.utc)
NOW_STR = 'Fri Dec 4 07:05:09 UTC 2026'

# Key and signature produced by amazon-cognito-identity-js 6.3.20 (AuthenticationHelper +
# CognitoUser's signature code) for seeded_int('kat-a'/'kat-b', 128) and the salt below.
KAT_SALT = '0a3f5c7e9b1d2f4a6c8e0b2d4f6a8c0e'
KAT_KEY = '1d4408d23ff460151885086c870415ec'
KAT_SIGNATURE = 'hOGF0HAm4PhDLyU98rRAYxk+eL4yubEzVka69vnjZ2w='

SALTS = ['0a3f5c7e9b1d2f4a6c8e0b2d4f6a8c0e', 'f3a1', '00ab12', 'b', '7fffffff00000000']


def floor_pi_shl(bits):
    """floor(pi * 2**bits) by Machin's formula in fixed point."""
    guard = 64
    one = 1 << (bits + guard)

    def arctan_inv(x):
        total, term, k, sign = 0, one // x, 1, 1
        while term:
            total += sign * (term // k)
            term //= x * x
            k += 2
            sign = -sign
        return total

    return (16 * arctan_inv(5) - 4 * arctan_inv(239)) >> guard


class GroupTest(unittest.TestCase):
    def test_n_is_the_rfc5054_3072_bit_group(self):
        # RFC 3526 / RFC 5054: p = 2^3072 - 2^3008 - 1 + 2^64 * (floor(2^2942 * pi) + 1690314)
        p = 2 ** 3072 - 2 ** 3008 - 1 + 2 ** 64 * (floor_pi_shl(2942) + 1690314)
        self.assertEqual(srp.N, p)
        self.assertEqual(srp.N, N)
        self.assertEqual(srp.G, 2)

    def test_pad_adds_a_zero_byte_only_when_the_top_bit_is_set(self):
        self.assertEqual(srp.pad(0x7f), b'\x7f')
        self.assertEqual(srp.pad(0x80), b'\x00\x80')
        self.assertEqual(srp.pad(0xabc), b'\x0a\xbc')
        self.assertEqual(srp.pad(0), b'\x00')


class SrpClientTest(unittest.TestCase):
    def client(self, seed):
        return srp.SrpClient(POOL_ID, 'client-id', small_a=seeded_int(seed, 128))

    def test_start_sends_username_and_unpadded_hex_a(self):
        c = self.client('kat-a')
        params = c.start('someone@example.com')
        self.assertEqual(params['USERNAME'], 'someone@example.com')
        self.assertEqual(params['SRP_A'], format(pow(2, seeded_int('kat-a', 128), N), 'x'))

    def test_matches_the_reference_library_vector(self):
        c = self.client('kat-a')
        c.start('someone@example.com')
        server = FakeSrpServer(POOL_ID, USER_ID, PASSWORD, KAT_SALT, seeded_int('kat-b', 128))
        out = c.answer(server.challenge(SECRET_BLOCK), PASSWORD, NOW)
        self.assertEqual(out['PASSWORD_CLAIM_SIGNATURE'], KAT_SIGNATURE)
        _, _, key = server.values(int(c.start('someone@example.com')['SRP_A'], 16))
        self.assertEqual(key.hex(), KAT_KEY)

    def test_client_and_server_agree_across_padding_branches(self):
        top_bits = {'A': set(), 'B': set(), 'S': set(), 'u': set()}
        for i in range(12):
            c = self.client('a-%d' % i)
            a_hex = c.start('someone@example.com')['SRP_A']
            server = FakeSrpServer(POOL_ID, USER_ID, PASSWORD, SALTS[i % len(SALTS)],
                                   seeded_int('b-%d' % i, 128))
            out = c.answer(server.challenge(SECRET_BLOCK), PASSWORD, NOW)
            self.assertTrue(server.verify(a_hex, out), 'vector %d' % i)
            self.assertEqual(out['USERNAME'], USER_ID)
            self.assertEqual(out['PASSWORD_CLAIM_SECRET_BLOCK'], SECRET_BLOCK)
            self.assertEqual(out['TIMESTAMP'], NOW_STR)
            A = int(a_hex, 16)
            u, S, _ = server.values(A)
            for name, value in (('A', A), ('B', server.B), ('S', S), ('u', u)):
                top_bits[name].add(pad_hex(value).startswith('00'))
        for name, seen in top_bits.items():
            self.assertEqual(seen, {True, False}, name)

    def test_wrong_password_does_not_verify(self):
        c = self.client('a-0')
        a_hex = c.start('someone@example.com')['SRP_A']
        server = FakeSrpServer(POOL_ID, USER_ID, PASSWORD, SALTS[0], seeded_int('b-0', 128))
        out = c.answer(server.challenge(SECRET_BLOCK), 'wrong', NOW)
        self.assertFalse(server.verify(a_hex, out))

    def test_hashes_with_user_id_for_srp_not_the_typed_username(self):
        c = self.client('a-1')
        a_hex = c.start('someone@example.com')['SRP_A']
        server = FakeSrpServer(POOL_ID, USER_ID, PASSWORD, SALTS[1], seeded_int('b-1', 128))
        challenge = server.challenge(SECRET_BLOCK)
        challenge['USERNAME'] = 'someone@example.com'
        out = c.answer(challenge, PASSWORD, NOW)
        self.assertTrue(server.verify(a_hex, out))
        self.assertEqual(out['USERNAME'], USER_ID)

    def test_rejects_b_that_is_zero_mod_n(self):
        c = self.client('a-2')
        c.start('someone@example.com')
        challenge = {'SALT': 'ab', 'SRP_B': format(N, 'x'), 'SECRET_BLOCK': SECRET_BLOCK,
                     'USER_ID_FOR_SRP': USER_ID}
        with self.assertRaises(ValueError):
            c.answer(challenge, PASSWORD, NOW)

    def test_random_a_is_fresh_per_client(self):
        a1 = srp.SrpClient(POOL_ID, 'c').start('x')['SRP_A']
        a2 = srp.SrpClient(POOL_ID, 'c').start('x')['SRP_A']
        self.assertNotEqual(a1, a2)


class TimestampTest(unittest.TestCase):
    def test_day_is_unpadded_and_names_are_english(self):
        self.assertEqual(srp.timestamp(NOW), NOW_STR)
        self.assertEqual(srp.timestamp(datetime.datetime(2026, 1, 15, 23, 0, 0, tzinfo=datetime.timezone.utc)),
                         'Thu Jan 15 23:00:00 UTC 2026')

    def test_converts_to_utc(self):
        kst = datetime.timezone(datetime.timedelta(hours=9))
        self.assertEqual(srp.timestamp(datetime.datetime(2026, 12, 4, 16, 5, 9, tzinfo=kst)), NOW_STR)


if __name__ == '__main__':
    unittest.main()
