import hashlib
import io
import runpy
import tempfile
import unittest
import zipfile
from pathlib import Path


unpack = runpy.run_path(str(Path(__file__).with_name('stage-nightly.py')))['unpack']


def archive(data, compression=zipfile.ZIP_STORED):
    raw = io.BytesIO()
    with zipfile.ZipFile(raw, 'w', compression=compression) as bundle:
        bundle.writestr('asset', data)
    return raw, 'sha256:' + hashlib.sha256(raw.getvalue()).hexdigest()


class ArchiveTest(unittest.TestCase):
    def test_restore_and_promotion(self):
        original, digest = archive(b'signed')
        copy, repacked = archive(b'signed', zipfile.ZIP_DEFLATED)
        changed, other = archive(b'edited')
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)
            with self.assertRaisesRegex(ValueError, 'digest mismatch'):
                unpack(changed, digest, directory, {'asset'})
            with self.assertRaisesRegex(ValueError, 'unexpected'):
                unpack(original, digest, directory, {'other'})
            unpack(copy, repacked, directory, {'asset'})
            unpack(original, digest, directory, {'asset'}, compare=True)
            with self.assertRaisesRegex(ValueError, 'changed file'):
                unpack(changed, other, directory, {'asset'}, compare=True)


if __name__ == '__main__':
    unittest.main()
