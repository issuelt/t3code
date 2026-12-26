import base64
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile

import yaml


def require(condition, message):
    if not condition:
        raise ValueError(message)


def valid_map_length(length, total):
    return type(length) is int and 0 < length < 2**32 and length < total - 4


def nitro(version):
    apk = f'T3-Code-Nitro-{version}-android.apk'
    return {apk, apk + '.sha256'}


def inventory(version):
    number = r'(?:0|[1-9][0-9]*)'
    match = re.fullmatch(rf'{number}\.{number}\.{number}-nightly\.([0-9]{{8}})\.[1-9][0-9]*', version)
    require(match, 'expected bare nightly version')
    datetime.datetime.strptime(match[1], '%Y%m%d')
    cli = {f't3-{version}-{suffix}' for suffix in ('darwin-arm64.tar.gz', 'linux-x64.tar.gz', 'win32-x64.zip')}
    prefix = f'T3-Code-{version}-'
    feeds = {
        'nightly-mac.yml': [prefix + 'arm64.zip', prefix + 'arm64.dmg'],
        'nightly-linux.yml': ['T3-Code-Nightly-x86_64.AppImage', prefix + 'amd64.deb'],
        'nightly.yml': [prefix + 'x64.exe'],
    }
    names = cli | set(feeds) | {'SHA256SUMS', prefix + 'android.apk'} | nitro(version)
    for targets in feeds.values():
        names.update(targets)
        names.update(name + '.blockmap' for name in targets if name.endswith(('.zip', '.dmg', '.exe')))
    return cli, feeds, names


class FeedLoader(yaml.SafeLoader):
    def construct_scalar(self, node):
        if node.tag == 'tag:yaml.org,2002:int':
            require(node.style is None and re.fullmatch('[1-9][0-9]*', node.value), 'expected plain positive decimal size')
        return super().construct_scalar(node)

    def construct_mapping(self, node, deep=False):
        require(all(key.tag == 'tag:yaml.org,2002:str' for key, value in node.value), 'non-string or merge key')
        result = super().construct_mapping(node, deep)
        require(len(result) == len(node.value), 'duplicate YAML key')
        return result


def check_feed(raw, version, targets, records):
    text = raw.decode('utf-8')
    require(not re.search('[\u0085\u2028\u2029]', text), 'ambiguous YAML line break: emit LF or CRLF')
    for token in yaml.scan(text):
        require(not isinstance(token, (yaml.AliasToken, yaml.AnchorToken, yaml.TagToken)), 'unsupported YAML indirection')
    feed = yaml.load(text, Loader=FeedLoader)
    require(isinstance(feed, dict) and set(feed) == {'version', 'files', 'path', 'sha512', 'releaseDate'}, 'feed keys')
    require(feed['version'] == version and feed['path'] == targets[0], 'wrong version or primary path')
    stamp = feed['releaseDate']
    require(isinstance(stamp, str) and re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z', stamp), 'expected UTC releaseDate with milliseconds')
    datetime.datetime.strptime(stamp, '%Y-%m-%dT%H:%M:%S.%fZ')
    files = feed['files']
    require(isinstance(files, list) and len(files) == len(targets), 'wrong target count')
    for target, entry in zip(targets, files):
        keys = {'url', 'sha512', 'size'}
        if target.endswith('.AppImage'):
            keys.add('blockMapSize')
            size = entry.get('blockMapSize') if isinstance(entry, dict) else None
            require(valid_map_length(size, records[target]['size']), 'invalid embedded block map length')
            require(size == records[target]['blockMapSize'], 'AppImage block map footer mismatch')
        require(isinstance(entry, dict) and set(entry) == keys and entry['url'] == target, f'expected {target}')
        require(type(entry['size']) is int and entry['size'] == records[target]['size'], f'size: {target}')
        digest = entry['sha512']
        require(isinstance(digest, str) and re.fullmatch('[A-Za-z0-9+/]{85}[AQgw]==', digest), f'SHA512 encoding: {target}')
        require(digest == records[target]['sha512'], f'SHA512: {target}')
    require(feed['sha512'] == files[0]['sha512'], 'primary SHA512')


def exact(actual, expected):
    require(actual == expected, f'missing {sorted(expected - actual)}, unexpected {sorted(actual - expected)}')


def groups_for(version):
    _, feeds, names = inventory(version)
    prefix = f'T3-Code-{version}-'
    groups = {
        'desktop-mac-arm64': ('nightly-mac.yml', 'darwin-arm64.tar.gz'),
        'desktop-linux-x64': ('nightly-linux.yml', 'linux-x64.tar.gz'),
        'desktop-win-x64': ('nightly.yml', 'win32-x64.zip'),
    }
    expected = {'android-apk': {prefix + 'android.apk'}, 'nitro-android-apk': nitro(version)}
    for group, (feed, archive) in groups.items():
        targets = feeds[feed]
        expected[group] = {feed, f't3-{version}-{archive}', *targets}
        expected[group].update(target + '.blockmap' for target in targets if target + '.blockmap' in names)
    return expected


def unpack(archive, digest, directory, required, compare=False):
    archive.seek(0)
    require('sha256:' + hashlib.file_digest(archive, 'sha256').hexdigest() == digest,
            f'GitHub artifact digest mismatch: {directory.name}')
    with zipfile.ZipFile(archive) as bundle:
        exact(set(bundle.namelist()), required)
        require(len(bundle.namelist()) == len(required), 'duplicate archive entry')
        for name in required:
            info = bundle.getinfo(name)
            require(stat.S_IFMT(info.external_attr >> 16) in (0, stat.S_IFREG), f'invalid archive entry: {name}')
            path = directory / name
            with bundle.open(info) as source:
                if compare:
                    with path.open('rb') as copy:
                        require(hashlib.file_digest(source, 'sha256').digest() ==
                                hashlib.file_digest(copy, 'sha256').digest(), f'changed file: {name}')
                else:
                    with path.open('xb') as target:
                        shutil.copyfileobj(source, target)


def download(version, artifacts):
    expected = groups_for(version)
    for item in artifacts:
        name = item['current']['name']
        required = expected[name]
        directory = Path('incoming') / name
        directory.mkdir(parents=True)
        # Re-uploading makes a new ZIP. Check both GitHub digests and compare
        # the uncompressed files against the original producer at promotion.
        for key in ('current', 'original'):
            if key not in item:
                continue
            artifact = item[key]
            require(artifact['name'] == name, 'wrong artifact')
            url = f"repos/{os.environ['GITHUB_REPOSITORY']}/actions/artifacts/{artifact['id']}/zip"
            with tempfile.TemporaryFile() as archive:
                subprocess.run(['gh', 'api', url], stdout=archive, check=True)
                unpack(archive, artifact['digest'], directory, required, compare=key == 'original')


def stage(version):
    cli, feeds, names = inventory(version)
    expected = groups_for(version)
    incoming = Path('incoming')
    exact({item.name for item in incoming.iterdir()}, set(expected))
    output = Path('release-assets')
    output.mkdir()
    for group, required in expected.items():
        directory = incoming / group
        require(directory.is_dir() and not directory.is_symlink(), 'invalid artifact directory')
        exact({item.name for item in directory.iterdir()}, required)
        for name in required:
            source = directory / name
            require(source.is_file() and not source.is_symlink() and source.stat().st_nlink == 1, 'invalid asset')
            require(source.stat().st_size > 0, f'empty asset: {name}')
            source.rename(output / name)
    records = {}
    for targets in feeds.values():
        for target in targets:
            path = output / target
            with path.open('rb') as stream:
                digest = hashlib.file_digest(stream, 'sha512')
                records[target] = {'size': path.stat().st_size, 'sha512': base64.b64encode(digest.digest()).decode()}
                if target.endswith('.AppImage'):
                    stream.seek(-4, 2)
                    records[target]['blockMapSize'] = int.from_bytes(stream.read(4), 'big')
    for name, targets in feeds.items():
        path = output / name
        require(path.stat().st_size <= 65536, f'oversized feed: {name}')
        check_feed(path.read_bytes(), version, targets, records)
    exact({item.name for item in output.iterdir()}, names - {'SHA256SUMS'})
    with (output / 'SHA256SUMS').open('x') as sums:
        for name in sorted(cli):
            with (output / name).open('rb') as stream:
                digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            print(f'{digest}  {name}', file=sums)


if __name__ == '__main__':
    version = sys.argv[1]
    if sys.argv[2:] == ['--restore']:
        download(version, [{'current': json.loads(os.environ['ARTIFACT'])}])
    elif sys.argv[2:] == ['--download']:
        download(version, json.loads(os.environ['ARTIFACTS']))
    else:
        require(len(sys.argv) == 2, 'unexpected arguments')
        stage(version)
