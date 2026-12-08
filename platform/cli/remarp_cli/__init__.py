"""remarp: command-line client for the Remarp presentation platform."""
from __future__ import annotations

import argparse
import getpass
import os
import sys
import urllib.parse
from typing import List, Optional

from .api import Api
from .session import CliError, Session, Transport, normalize_base_url

DEFAULT_BASE_URL = 'https://presentation.atomai.click'


def resolve_base_url(flag: Optional[str]) -> str:
    base = normalize_base_url(flag or os.environ.get('REMARP_BASE_URL') or DEFAULT_BASE_URL)
    parts = urllib.parse.urlsplit(base)
    local = parts.scheme == 'http' and parts.hostname in ('localhost', '127.0.0.1')
    if not (parts.scheme == 'https' or local) or not parts.hostname:
        raise CliError('base URL must be https:// (got %r)' % base)
    return base


def _prompt_new_password() -> str:
    print('A new password is required for this account.', file=sys.stderr)
    first = getpass.getpass('New password: ')
    if not first:
        raise CliError('the new password is empty')
    if getpass.getpass('Repeat new password: ') != first:
        raise CliError('the new passwords do not match')
    return first


def _login(session: Session, args: argparse.Namespace) -> int:
    username = args.username
    if not username:
        try:
            username = input('E-mail: ').strip()
        except EOFError:
            username = ''
    if not username:
        raise CliError('an e-mail address is required')
    password = getpass.getpass('Password: ')
    session.login(username, password, new_password=_prompt_new_password)
    print('Signed in to %s as %s' % (session.base_url, username))
    return 0


def _whoami(session: Session, args: argparse.Namespace) -> int:
    me = Api(session).get('/api/v1/me') or {}
    entry = session.entry() or {}

    def names(key: str) -> str:
        return ', '.join(me.get(key) or []) or '-'

    print('Signed in to %s as %s' % (session.base_url, entry.get('username', '?')))
    print('  sub:      %s' % me.get('sub', '-'))
    print('  name:     %s' % (me.get('name') or '-'))
    print('  admin:    %s' % ('yes' if me.get('isAdmin') else 'no'))
    print('  owned:    %s' % names('owned'))
    print('  editing:  %s' % names('editing'))
    return 0


def _logout(session: Session, args: argparse.Namespace) -> int:
    def warn(e: CliError) -> None:
        print('remarp: warning: could not revoke the refresh token (%s)' % e, file=sys.stderr)

    if session.logout(on_revoke_error=warn):
        print('Signed out of %s' % session.base_url)
    else:
        print('Not signed in to %s' % session.base_url)
    return 0


def _parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument('--base-url', default=argparse.SUPPRESS,
                        help='platform URL (default: $REMARP_BASE_URL or %s)' % DEFAULT_BASE_URL)
    parser = argparse.ArgumentParser(prog='remarp', parents=[common])
    sub = parser.add_subparsers(dest='command', metavar='command')
    sub.required = True
    login = sub.add_parser('login', parents=[common], help='sign in with your e-mail and password')
    login.add_argument('--username', help='e-mail address (prompted when omitted)')
    login.set_defaults(run=_login)
    sub.add_parser('whoami', parents=[common], help='show the signed-in account').set_defaults(run=_whoami)
    sub.add_parser('logout', parents=[common], help='sign out and revoke the session').set_defaults(run=_logout)
    return parser


def main(argv: Optional[List[str]] = None, transport: Optional[Transport] = None) -> int:
    args = _parser().parse_args(argv)
    try:
        session = Session(resolve_base_url(getattr(args, 'base_url', None)), transport=transport)
        return args.run(session, args)
    except CliError as e:
        print('remarp: error: %s' % e, file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print(file=sys.stderr)
        return 1
