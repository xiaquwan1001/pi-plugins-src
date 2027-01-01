"""Offline controls: synthetic directories/board only, no real Pi, Hub, npm or registry."""
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import cutover as c


class Cutover(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        agent, work = root / 'agent', root / 'work'
        work.mkdir(mode=0o700)
        live, slot = agent / 'npm', work / 'slot'
        db = agent / 'state/taskboard/board.db'
        for ctx in [patch.multiple(c, AGENT=agent, WORK=work, LIVE=live, SLOT=slot, DB=db,
                                   BASELINE=root / 'baseline.json'),
                    patch.dict(os.environ, {'PATH': f'{agent}/bin:/usr/bin:/bin'}, clear=True),
                    patch.object(c, 'smoke'), patch.object(c, 'install'), patch.object(c, 'stopped')]:
            ctx.start()
            self.addCleanup(ctx.stop)
        (agent / 'bin').mkdir(parents=True)
        (agent / 'bin/taskboard').symlink_to(live / 'node_modules/.bin/taskboard')
        (agent / 'settings.json').write_text(json.dumps({'packages': ['npm:pi-taskboard@latest']}))
        self.release(c.OLD)
        self.package(live, c.OLD)
        db.parent.mkdir(parents=True)
        self.conn = sqlite3.connect(db, isolation_level=None)
        self.addCleanup(self.conn.close)
        self.conn.executescript('''
            PRAGMA user_version=11;
            CREATE TABLE tasks(id,state); CREATE TABLE leases(task_id);
            CREATE TABLE task_members(task_id,state); CREATE TABLE callback_outbox(state);
            CREATE TABLE resource_locks(task_id); CREATE TABLE board_config(board,auto_dispatch);
            INSERT INTO tasks VALUES(1,'review-required'), (2,'done');
            INSERT INTO resource_locks VALUES(1); INSERT INTO task_members VALUES(2,'done');
            INSERT INTO callback_outbox VALUES('sent');
        ''')

    def release(self, version):
        entry = dict(name=c.NAME, version=version, tag='latest', registry=c.REGISTRY,
                     sourceCommit='a' * 40, verifiedAt='2027-01-01T00:00:00Z', sri='sha512-' + 'A' * 86 + '==')
        c.BASELINE.write_text(json.dumps({'packages': {c.NAME: entry}}))

    def package(self, root, version):
        (root / c.CLI).parent.mkdir(parents=True, exist_ok=True)
        (root / c.CLI).write_text('fixture')
        (root / c.CLI).chmod(0o700)
        (root / 'node_modules/.bin').mkdir(exist_ok=True)
        link = root / 'node_modules/.bin/taskboard'
        if not link.is_symlink():
            link.symlink_to('../pi-taskboard/bin/taskboard.mjs')
        (root / c.PKG / 'package.json').write_text(json.dumps({'name': c.NAME, 'version': version}))
        base = {'dependencies': {c.NAME: version}}
        (root / 'package.json').write_text(json.dumps(base))
        item = dict(version=version, integrity=c.released() if version == c.NEW else 'old',
                    resolved=f'{c.REGISTRY}/{c.NAME}/-/{c.NAME}-{version}.tgz')
        (root / 'package-lock.json').write_text(json.dumps({'packages': {'': base, str(c.PKG): item}}))

    def stage(self):
        self.release(c.NEW)
        c.install.side_effect = lambda root, home: self.package(root, c.NEW)
        c.prepare()

    def test_unpublished_or_changed_install_cannot_switch(self):
        self.assertRaises(SystemExit, c.prepare)
        c.install.assert_not_called()
        self.stage()
        self.assertRaises(SystemExit, c.prepare)
        (c.LIVE / 'other').write_text('changed')
        self.assertRaises(SystemExit, c.switch, False)
        self.assertEqual(c.version(c.LIVE), c.OLD)

    def test_drain_and_keep_frozen(self):
        c.inspect_board()
        pristine = sqlite3.connect(':memory:')
        self.addCleanup(pristine.close)
        self.conn.backup(pristine)
        for sql in ["INSERT INTO tasks VALUES(3,'reserved')", "INSERT INTO leases VALUES(3)",
                    "INSERT INTO task_members VALUES(1,'review-required')", "INSERT INTO board_config VALUES('test',1)",
                    "INSERT INTO resource_locks VALUES(3)", "INSERT INTO callback_outbox VALUES('pending')",
                    "INSERT INTO callback_outbox VALUES('sending')", 'PRAGMA user_version=10']:
            with self.subTest(sql=sql):
                self.conn.execute(sql)
                self.assertRaises(SystemExit, c.inspect_board)
                pristine.backup(self.conn)
                c.inspect_board()
        with patch.dict(os.environ, PI_TASKBOARD_CALLBACKS='[]'):
            self.assertRaises(SystemExit, c.inspect_board)

    def test_apply_and_rollback_keep_original_tree_and_database(self):
        before = c.fingerprint(c.LIVE), c.DB.read_bytes()
        self.stage()
        c.stopped.side_effect = SystemExit('active')
        self.assertRaises(SystemExit, c.switch, False)
        self.assertEqual(c.version(c.LIVE), c.OLD)
        c.stopped.side_effect = None
        c.switch(False)
        self.assertEqual(c.version(c.LIVE), c.NEW)
        self.assertRaises(SystemExit, c.switch, False)
        c.switch(True)
        self.assertEqual(before, (c.fingerprint(c.LIVE), c.DB.read_bytes()))


if __name__ == '__main__':
    unittest.main()
