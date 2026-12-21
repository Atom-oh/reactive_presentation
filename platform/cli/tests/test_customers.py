import contextlib
import io
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import remarp_cli  # noqa: E402
from remarp_cli import cli  # noqa: E402
from remarp_cli.api import ApiError  # noqa: E402
from fake_platform import FakePlatform  # noqa: E402

PASSWORD = 'correct-horse-9'


class CustomerCommandTest(unittest.TestCase):
    def setUp(self):
        self.api = FakePlatform()

    def run_cli(self, *argv, passwords=()):
        out, err = io.StringIO(), io.StringIO()
        prompts = mock.Mock(side_effect=list(passwords))
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), \
                mock.patch.object(cli, 'Api', lambda session: self.api), \
                mock.patch.object(cli.getpass, 'getpass', prompts):
            code = remarp_cli.main(['--base-url', 'https://fake.test'] + list(argv))
        self.prompts = prompts
        return code, out.getvalue(), err.getvalue()

    def customer_writes(self):
        return [c for c in self.api.calls if c[1].startswith('/api/v1/admin/customers')]

    def test_set_sends_the_password_once_and_never_prints_it(self):
        code, out, err = self.run_cli('customer', 'set', 'acme', passwords=[PASSWORD, PASSWORD])
        self.assertEqual(code, 0, err)
        self.assertEqual(self.customer_writes(), [('PUT', '/api/v1/admin/customers/acme', {'password': PASSWORD})])
        self.assertEqual(self.prompts.call_count, 2)
        self.assertNotIn(PASSWORD, out + err)
        for prompt in self.prompts.call_args_list:
            self.assertNotIn(PASSWORD, str(prompt))
        self.assertIn('Created customer acme', out)
        self.assertIn('acme', self.api.customers)

    def test_set_again_changes_the_password(self):
        self.api.customers['acme'] = {}
        code, out, err = self.run_cli('customer', 'set', 'acme', passwords=[PASSWORD, PASSWORD])
        self.assertEqual(code, 0, err)
        self.assertIn('Changed the password of customer acme', out)

    def test_set_refuses_a_mismatch_or_short_password(self):
        for first, second in ((PASSWORD, PASSWORD + 'x'), ('short-7', 'short-7'), ('', ''),
                              # 7 code points and 7 UTF-16 units: too short for the API too.
                              ('비밀번호한글1', '비밀번호한글1')):
            code, out, err = self.run_cli('customer', 'set', 'acme', passwords=[first, second])
            self.assertEqual(code, 1, (first, err))
            self.assertIn('remarp: error:', err)
            self.assertNotIn('Traceback', err)
            if first:
                self.assertNotIn(first, out + err)
                self.assertNotIn(second, out + err)
        self.assertEqual(self.api.calls, [])

    def test_the_length_counts_like_the_api(self):
        # Code points without edge whitespace for the minimum: 4 emoji (8 UTF-16 units) and 7 letters
        # padded with spaces are too short for the API, so the CLI refuses them before asking twice.
        for short in ('\U0001F511' * 4, '  abcdefg  ', ' ' * 8):
            code, out, err = self.run_cli('customer', 'set', 'acme', passwords=[short, short])
            self.assertEqual(code, 1, (short, err))
            self.assertIn('at least 8 characters', err)
            self.assertEqual(self.prompts.call_count, 1)
        # UTF-16 code units for the maximum: 64 emoji are 128 units, one more is too long.
        code, out, err = self.run_cli('customer', 'set', 'acme', passwords=['\U0001F511' * 65] * 2)
        self.assertEqual(code, 1, err)
        self.assertIn('at most 128 characters', err)
        self.assertEqual(self.api.calls, [])
        # Edge spaces stay in what is sent: the gate hashes what the customer types.
        padded = ' ' + PASSWORD + ' '
        longest = '\U0001F511' * 64
        for password in (padded, longest):
            code, out, err = self.run_cli('customer', 'set', 'acme', passwords=[password, password])
            self.assertEqual(code, 0, err)
            self.assertEqual(self.customer_writes()[-1], ('PUT', '/api/v1/admin/customers/acme', {'password': password}))
            self.assertNotIn(password.strip(), out + err)

    def test_set_prints_api_warnings_but_still_succeeds(self):
        self.api.customer_warnings = ['logo_not_cleared', 'catalog_not_published']
        code, out, err = self.run_cli('customer', 'set', 'acme', passwords=[PASSWORD, PASSWORD])
        self.assertEqual(code, 0, err)
        self.assertIn('Created customer acme', out)
        self.assertIn('remarp: warning: the previous logo could not be cleared', err)
        self.assertIn('remarp: warning: the catalogs could not be republished', err)
        self.assertNotIn(PASSWORD, out + err)

    def test_edge_whitespace_matches_javascript_trim(self):
        # trim() removes U+FEFF and keeps U+001F; Python's bare strip() does the opposite.
        for password, ok in (('\ufeff' + 'abcdefg', False), ('\x1f' + 'abcdefg', True)):
            code, out, err = self.run_cli('customer', 'set', 'acme', passwords=[password, password])
            self.assertEqual(code, 0 if ok else 1, (repr(password), err))

    def test_set_reports_api_refusals_without_the_password(self):
        self.api.seed('deck-a', {'index.html': b'x'})
        code, out, err = self.run_cli('customer', 'set', 'deck-a', passwords=[PASSWORD, PASSWORD])
        self.assertEqual(code, 1)
        self.assertIn('a deck is named deck-a', err)
        self.assertNotIn(PASSWORD, out + err)

    def test_set_explains_a_name_the_slug_rules_refuse(self):
        for code_name in ('reserved', 'invalid_slug'):
            self.api.customer_errors = [ApiError(400, code_name, {'code': code_name})]
            code, out, err = self.run_cli('customer', 'set', 'api', passwords=[PASSWORD, PASSWORD])
            self.assertEqual(code, 1, err)
            self.assertIn('api cannot be a customer name', err)
            self.assertNotIn('%s: %s' % (code_name, code_name), err)
            self.assertNotIn(PASSWORD, out + err)

    def test_set_without_a_password_on_stdin_is_an_error(self):
        for passwords in ([EOFError()], [PASSWORD, EOFError()]):
            code, out, err = self.run_cli('customer', 'set', 'acme', passwords=passwords)
            self.assertEqual(code, 1, err)
            self.assertIn('remarp: error: no password entered', err)
            self.assertNotIn('Traceback', err)
        self.assertEqual(self.api.calls, [])

    def test_set_and_remove_by_a_non_admin_say_admins_only(self):
        self.api.customer_errors = [ApiError(403, 'forbidden', {'code': 'forbidden'})] * 2
        code, out, err = self.run_cli('customer', 'set', 'acme', passwords=[PASSWORD, PASSWORD])
        self.assertEqual(code, 1)
        self.assertIn('only admins', err)
        self.assertNotIn(PASSWORD, out + err)
        code, out, err = self.run_cli('customer', 'remove', 'acme')
        self.assertEqual(code, 1)
        self.assertIn('only admins', err)

    def test_names_are_url_quoted(self):
        self.run_cli('customer', 'set', 'a/b?c', passwords=[PASSWORD, PASSWORD])
        self.run_cli('customer', 'remove', 'a/b?c')
        self.assertEqual([c[:2] for c in self.api.calls], [('PUT', '/api/v1/admin/customers/a%2Fb%3Fc'),
                                                           ('DELETE', '/api/v1/admin/customers/a%2Fb%3Fc')])

    def test_list_prints_names_and_counts(self):
        self.api.customers.update({'acme': {}, 'beta': {}})
        self.api.seed('deck-a', {'index.html': b'a'}, customer='acme')
        self.api.seed('deck-b', {'index.html': b'b'}, customer='acme')
        self.api.seed('deck-c', {'index.html': b'c'})
        code, out, err = self.run_cli('customer', 'list')
        self.assertEqual(code, 0, err)
        self.assertEqual(out, 'acme  2 decks\nbeta  0 decks\n')
        self.assertEqual(self.api.calls, [('GET', '/api/v1/customers', None)])

    def test_list_says_deck_for_one(self):
        self.api.customers['acme'] = {}
        self.api.seed('deck-a', {'index.html': b'a'}, customer='acme')
        self.assertEqual(self.run_cli('customer', 'list')[1], 'acme  1 deck\n')

    def test_list_with_no_customers(self):
        code, out, err = self.run_cli('customer', 'list')
        self.assertEqual(code, 0, err)
        self.assertEqual(out, '(no customers)\n')

    def test_remove_calls_delete(self):
        self.api.customers['acme'] = {}
        code, out, err = self.run_cli('customer', 'remove', 'acme')
        self.assertEqual(code, 0, err)
        self.assertEqual(self.customer_writes(), [('DELETE', '/api/v1/admin/customers/acme', None)])
        self.assertNotIn('acme', self.api.customers)
        self.assertIn('Removed customer acme', out)

    def test_remove_reports_remaining_decks_and_unknown_customers(self):
        self.api.customers['acme'] = {}
        self.api.seed('deck-a', {'index.html': b'a'}, customer='acme')
        code, out, err = self.run_cli('customer', 'remove', 'acme')
        self.assertEqual(code, 1)
        self.assertIn('acme still has decks', err)
        code, out, err = self.run_cli('customer', 'remove', 'gamma')
        self.assertEqual(code, 1)
        self.assertIn('no customer named gamma', err)

    def test_customer_needs_a_subcommand(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            with self.assertRaises(SystemExit):
                remarp_cli.main(['customer'])
        self.assertIn('the following arguments are required: action', err.getvalue())


if __name__ == '__main__':
    unittest.main()
