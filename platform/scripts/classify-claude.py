"""Classify the two existing public Claude decks using the signed-in remarp session."""
import argparse

from remarp_cli.api import Api
from remarp_cli.session import CliError, Session, normalize_base_url

SLUGS = ('claude-code-fsi', 'claude-code-plugin-marketplace')


def classify(api, apply=False):
    workspace = api.get('/api/v1/workspace')
    if not workspace.get('canPublish') or 'folders' not in workspace:
        raise CliError('Publisher access and a folder-enabled API are required.')
    decks = {deck['slug']: deck for deck in workspace['decks']}
    for slug in SLUGS:
        deck = decks.get(slug)
        if (not deck or not deck.get('editable') or deck.get('customer') or
                deck.get('takenDown') or deck.get('unreleased') or not deck.get('headRev')):
            raise CliError(f'{slug} must be an editable, live public deck.')
        if deck.get('folderId') not in (None, 'claude'):
            raise CliError(f'{slug} is already classified elsewhere.')
        print(f"{slug} v{deck['headRev']}: {deck.get('folderId') or 'unclassified'} -> claude")
    if not apply:
        return
    folder = api.post('/api/v1/folders', {'name': 'Claude'})
    if folder != {'id': 'claude', 'name': 'Claude'}:
        raise CliError('Unexpected folder. Check the folder list.')
    for slug in SLUGS:
        deck = decks[slug]
        # Same-target PUT also repairs a previous partial catalog refresh.
        api.put(f'/api/v1/decks/{slug}/folder', {
            'folderId': folder['id'], 'baseRev': deck['headRev'],
            'folderRevision': deck.get('folderRevision', 0),
        })


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base-url', required=True)
    parser.add_argument('--apply', action='store_true', help='Apply the plan (default is read only)')
    args = parser.parse_args()
    try:
        classify(Api(Session(normalize_base_url(args.base_url))), args.apply)
    except CliError as error:
        parser.error(str(error))
