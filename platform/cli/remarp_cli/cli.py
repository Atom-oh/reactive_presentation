"""remarp command line: argument parsing and subcommands."""
from __future__ import annotations

import argparse
import getpass
import os
import sys
import urllib.parse
from pathlib import Path
from typing import Any, Callable, List, Optional

from . import importer, publish
from .api import Api, ApiError
from .session import CliError, Session, Transport, normalize_base_url

DEFAULT_BASE_URL = 'https://presentation.atomai.click'
MIN_CUSTOMER_PASSWORD = 8
MAX_CUSTOMER_PASSWORD = 128
# What JavaScript's String.prototype.trim removes, so the CLI counts the minimum as the API does.
JS_WHITESPACE = ('\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007'
                 '\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')
CUSTOMER_WARNINGS = {
    'logo_not_cleared': "the previous logo could not be cleared; remove it from the dashboard's logo settings",
    'catalog_not_published': 'the catalogs could not be republished; the next customer change or deck publish will',
}


def resolve_base_url(flag: Optional[str]) -> str:
    return normalize_base_url(flag or os.environ.get('REMARP_BASE_URL') or DEFAULT_BASE_URL)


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


def _publish(session: Session, args: argparse.Namespace) -> int:
    folder = Path(args.dir)
    state = publish.read_state(folder)
    slug = args.slug or (state['slug'] if state else folder.resolve().name)
    publish.publish(Api(session), folder, slug, allow_common_changes=args.allow_common_changes,
                    overwrite=args.overwrite, customer=args.customer, framework_root=args.framework_root,
                    refresh_viewer=args.refresh_viewer)
    return 0


def _customer_path(name: str) -> str:
    return '/api/v1/admin/customers/%s' % urllib.parse.quote(name, safe='')


def _admin_call(call: Callable[[], Any]) -> Any:
    try:
        return call()
    except ApiError as e:
        if e.status == 403:
            raise CliError('only admins can create, change or remove customers') from e
        raise


def _read_password(prompt: str) -> str:
    try:
        return getpass.getpass(prompt)
    except EOFError as e:
        raise CliError('no password entered') from e


def _prompt_customer_password(name: str) -> str:
    first = _read_password('Password for %s: ' % name)
    # As the API counts: the minimum in code points without edge whitespace (Python's len), the
    # maximum in UTF-16 code units (JavaScript's length). The password itself is sent as typed.
    if len(first.strip(JS_WHITESPACE)) < MIN_CUSTOMER_PASSWORD:
        raise CliError('the password must be at least %d characters, not counting leading or trailing spaces'
                       % MIN_CUSTOMER_PASSWORD)
    if len(first.encode('utf-16-le')) // 2 > MAX_CUSTOMER_PASSWORD:
        raise CliError('the password must be at most %d characters' % MAX_CUSTOMER_PASSWORD)
    if _read_password('Repeat password: ') != first:
        raise CliError('the passwords do not match')
    return first


def _customer_set(session: Session, args: argparse.Namespace) -> int:
    password = _prompt_customer_password(args.name)
    api = Api(session)
    try:
        resp = _admin_call(lambda: api.put(_customer_path(args.name), {'password': password})) or {}
    except ApiError as e:
        if e.status == 400 and e.code in ('reserved', 'invalid_slug'):
            raise CliError('%s cannot be a customer name: it is reserved or not a valid slug '
                           '(lowercase letters, digits and hyphens)' % args.name) from e
        raise
    print('%s customer %s' % ('Created' if resp.get('created') else 'Changed the password of', args.name))
    # The password is set either way; these name a later step that still needs attention.
    for warning in resp.get('warnings') or []:
        print('remarp: warning: %s' % CUSTOMER_WARNINGS.get(warning, warning), file=sys.stderr)
    return 0


def _customer_remove(session: Session, args: argparse.Namespace) -> int:
    api = Api(session)
    try:
        _admin_call(lambda: api.delete(_customer_path(args.name)))
    except ApiError as e:
        if e.status != 404:
            raise
        raise CliError('there is no customer named %s' % args.name) from e
    print('Removed customer %s' % args.name)
    return 0


def _customer_list(session: Session, args: argparse.Namespace) -> int:
    customers = (Api(session).get('/api/v1/customers') or {}).get('customers') or []
    if not customers:
        print('(no customers)')
    for c in customers:
        n = int(c.get('decks') or 0)
        print('%s  %d %s' % (c.get('name'), n, 'deck' if n == 1 else 'decks'))
    return 0


def _pull(session: Session, args: argparse.Namespace) -> int:
    publish.pull(Api(session), args.slug, Path(args.dir or args.slug), rev=args.rev)
    return 0


def _editors(session: Session, args: argparse.Namespace) -> int:
    body = {'add': args.add} if args.add else {'remove': args.remove}
    resp = Api(session).put(publish.deck_path(args.slug, '/editors'), body) or {}
    print('Editors of %s: %s' % (args.slug, ', '.join(resp.get('editors') or []) or '-'))
    return 0


def _import(session: Session, args: argparse.Namespace) -> int:
    return importer.run(Api(session), Path(args.repo_root), dry_run=args.dry_run,
                        allow_common_changes=args.allow_common_changes).exit_code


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

    pub = sub.add_parser('publish', parents=[common], help='upload a deck folder as its next version')
    pub.add_argument('dir', help='deck folder')
    pub.add_argument('--framework-root', type=Path, help='shared framework directory containing 4.0/ for HTML v1')
    pub.add_argument('--slug', help='deck slug (default: the pulled slug, else the folder name)')
    pub.add_argument('--refresh-viewer', action='store_true',
                     help='create a new version even with identical sources to apply the deployed viewer')
    pub.add_argument('--allow-common-changes', action='store_true',
                     help='publish even when common/ files differ from the head version')
    pub.add_argument('--overwrite', action='store_true',
                     help='replace the platform head even though this folder was not pulled from it')
    pub.add_argument('--customer', metavar='NAME',
                     help="make a new deck a customer deck (an existing deck keeps its own customer)")
    pub.set_defaults(run=_publish)

    pull = sub.add_parser('pull', parents=[common], help='download a deck version into a new folder')
    pull.add_argument('slug')
    pull.add_argument('dir', nargs='?', help='destination folder (default: ./<slug>)')
    pull.add_argument('--rev', type=int, help='version to download (default: head)')
    pull.set_defaults(run=_pull)

    ed = sub.add_parser('editors', parents=[common], help='add or remove editors of a deck you own')
    ed.add_argument('slug')
    action = ed.add_mutually_exclusive_group(required=True)
    action.add_argument('--add', action='append', metavar='EMAIL', help='verified e-mail of a user to add')
    action.add_argument('--remove', action='append', metavar='SUB', help='user id (sub) of an editor to remove')
    ed.set_defaults(run=_editors)

    cust = sub.add_parser('customer', parents=[common], help='list customers; (admin) create or remove one')
    cust_sub = cust.add_subparsers(dest='customer_command', metavar='action')
    cust_sub.required = True
    cs = cust_sub.add_parser('set', parents=[common], help='(admin) create a customer or change its password')
    cs.add_argument('name')
    cs.set_defaults(run=_customer_set)
    cr = cust_sub.add_parser('remove', parents=[common], help='(admin) remove a customer that has no decks')
    cr.add_argument('name')
    cr.set_defaults(run=_customer_remove)
    cust_sub.add_parser('list', parents=[common], help='customers and their deck counts').set_defaults(
        run=_customer_list)

    imp = sub.add_parser('import', parents=[common], help='(admin) import the presentations repository')
    imp.add_argument('repo_root', help='repository root holding the hub index.html')
    imp.add_argument('--dry-run', action='store_true', help='list what would be imported and upload nothing')
    imp.add_argument('--allow-common-changes', action='store_true',
                     help="publish every deck even when its common/ files differ from the deck's head version")
    imp.set_defaults(run=_import)
    return parser


def main(argv: Optional[List[str]] = None, transport: Optional[Transport] = None) -> int:
    args = _parser().parse_args(argv)
    try:
        session = Session(resolve_base_url(getattr(args, 'base_url', None)), transport=transport)
        return args.run(session, args)
    except CliError as e:
        print('remarp: error: %s' % e, file=sys.stderr)
        return getattr(e, 'exit_code', 1)
    except KeyboardInterrupt:
        print(file=sys.stderr)
        return 1
