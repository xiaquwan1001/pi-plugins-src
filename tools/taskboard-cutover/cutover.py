#!/usr/bin/env python3
"""Operator-only, single host, official npm 0.15.0 -> 0.16.0. Never manage Hub or write the board."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import sqlite3
import subprocess as sp
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
BASELINE = ROOT.parent / '.pi-release' / ROOT.name / 'baseline/baseline.json'
OLD, NEW = '0.15.0', '0.16.0'
NAME = 'pi-taskboard'
REGISTRY = 'https://registry.npmjs.org'
AGENT = Path.home() / '.pi/agent'
DB = AGENT / 'state/taskboard/board.db'
LIVE = AGENT / 'npm'
WORK = ROOT.parent / 'state' / f'taskboard-{NEW}'
SLOT = WORK / 'slot'
PKG = Path('node_modules') / NAME
CLI = PKG / 'bin/taskboard.mjs'


def require(ok, message):
    if not ok:
        raise SystemExit('STOP: ' + message)


def read(file):
    return json.loads(file.read_bytes())


def released():
    record = read(BASELINE)['packages'][NAME]
    require(record['version'] == NEW and record['tag'] == 'latest' and
            record['registry'].rstrip('/') == REGISTRY and record['name'] == NAME and
            re.fullmatch(r'[0-9a-f]{40}', record['sourceCommit']) and record['verifiedAt'] and
            re.fullmatch(r'sha512-[A-Za-z0-9+/]{86}==', record['sri']),
            '缺少正式发布基线 pi-taskboard@0.16.0；不要停 Hub，不用开发包代替。')
    return record['sri']


def wiring():
    for key, expected in [('PI_CODING_AGENT_DIR', AGENT), ('PI_TASKBOARD_STATE', DB.parent)]:
        value = os.environ.get(key, '').strip()
        require(not value or Path(value).expanduser().resolve() == expected, f'{key} 不是本机默认值')
    sources = read(AGENT / 'settings.json')['packages']
    require([s for s in sources if NAME in str(s)] == ['npm:pi-taskboard@latest'], 'Pi 包声明不是唯一的 npm:pi-taskboard@latest')
    require(LIVE.is_dir() and LIVE.resolve() == LIVE and not (LIVE / '.npmrc').exists(), 'npm 路径或配置不符')
    require((AGENT / 'bin/taskboard').resolve(strict=True) == LIVE / CLI and
            Path(shutil.which('taskboard') or '.').resolve() == LIVE / CLI, 'CLI 与扩展未指向同一份包')


def inspect_board():
    require(DB.is_file() and DB.resolve() == DB, '没有找到预期的生产库；不建空板')
    db = sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True, timeout=3)
    try:
        db.execute('BEGIN')
        require(db.execute('PRAGMA user_version').fetchone() == (11,), '只支持 v11，不自动迁库')
        require(db.execute('PRAGMA quick_check').fetchall() == [('ok',)], '数据库检查未通过')
        counts = dict(zip(('active', 'leases', 'legacy', 'webhooks', 'unexplained_locks'), db.execute("""
          SELECT (SELECT count(*) FROM tasks WHERE state IN ('doing','reserved')),
                 (SELECT count(*) FROM leases),
                 (SELECT count(*) FROM task_members m LEFT JOIN tasks t ON t.id=m.task_id
                    WHERE t.id IS NULL OR t.state NOT IN ('done','failed','cancelled')
                       OR m.state IN ('doing','reserved','review-required')),
                 (SELECT count(*) FROM callback_outbox WHERE state IN ('pending','sending')),
                 (SELECT count(*) FROM resource_locks r LEFT JOIN tasks t ON t.id=r.task_id
                    WHERE t.id IS NULL OR t.state != 'review-required')
        """).fetchone()))
        holds = db.execute("SELECT count(*) FROM tasks WHERE state='review-required'").fetchone()[0]
        auto = db.execute('SELECT board FROM board_config WHERE auto_dispatch != 0 ORDER BY board').fetchall()
    finally:
        db.close()
    counts['auto'] = len(auto)
    counts['callback_env'] = sum(bool(os.getenv(k, '').strip()) for k in ('PI_TASKBOARD_CALLBACKS', 'PI_TASKBOARD_CALLBACK_URL'))
    print('v11', counts, 'frozen (keep):', holds)
    for board, in auto:
        require(board.isprintable() and not board.startswith('-'), '存在需人工核对的 board 名')
        print('记录此板后逐一关闭：taskboard config', shlex.quote(board), '--auto-dispatch off')
    require(not any(counts.values()), '请先用当前版本排空或核对；不要强制解锁。')


def fingerprint(root, others=False):
    # Include bytes, modes and relative .bin targets, never session state or credentials.
    digest = hashlib.sha256()
    for p in sorted(root.rglob('*')):
        rel = p.relative_to(root)
        if p.is_symlink():
            require(not p.readlink().is_absolute() and p.resolve(strict=True).is_relative_to(root), 'npm 树含外部链接')
            data = str(p.readlink()).encode()
        elif p.is_dir():
            data = b''
        else:
            require(p.is_file(), 'npm 树含特殊文件')
            data = p.read_bytes()
        if others and (rel.is_relative_to(PKG) or str(rel) in ('package.json', 'package-lock.json', 'node_modules/.package-lock.json')):
            continue
        digest.update(repr((str(rel), p.lstat().st_mode, hashlib.sha256(data).digest())).encode())
    return digest.hexdigest()


def version(root):
    pkg = read(root / PKG / 'package.json')
    require(pkg['name'] == NAME and (root / 'node_modules/.bin/taskboard').resolve(strict=True) == root / CLI,
            '包或 bin 链接异常')
    lock = read(root / 'package-lock.json')['packages']
    require([k for k in lock if k.endswith(str(PKG))] == [str(PKG)] and
            lock[str(PKG)]['version'] == pkg['version'], '锁文件、包版本或副本数量异常')
    return pkg['version']


def isolated(home):
    return dict(PATH=os.environ['PATH'], HOME=str(home), LANG='C.UTF-8', PI_OFFLINE='1',
                PI_CODING_AGENT_DIR=str(home / 'agent'), PI_TASKBOARD_STATE=str(home / 'test-board'),
                PI_TASKBOARD_MAILBOX_BIN='/bin/false', PI_TASKBOARD_PI_BIN='/bin/false',
                npm_config_update_notifier='false', npm_config_userconfig=str(home / 'user.npmrc'),
                npm_config_globalconfig=str(home / 'global.npmrc'))


def smoke(root):
    with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
        home = Path(tmp)
        env = isolated(home)
        agent = home / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps({'packages': [str(root / PKG)]}))
        def run(args, data=''):
            return sp.run(args, cwd=tmp, env=env, input=data, text=True, capture_output=True, timeout=30, check=True).stdout
        cmd = [str(root / 'node_modules/.bin/taskboard')]
        task = json.loads(run(cmd + ['create', 'offline check', '--draft', '--json']))['task']
        require(task['state'] == 'new' and json.loads(run(cmd + ['show', task['id'], '--json']))['ok'], 'CLI 临时板冒烟失败')
        out = run(['pi', '--offline', '--mode', 'rpc', '--no-session', '--no-skills', '--no-prompt-templates',
                   '--no-themes', '--no-context-files', '--no-mcp'], '{"type":"get_commands","id":"check"}\n')
        events = [json.loads(line) for line in out.splitlines() if line.strip()]
        commands = [c['name'] for e in events if e.get('id') == 'check' and e.get('success') for c in e['data']['commands']]
        require(commands.count('board') == 1 and all(e.get('type') != 'extension_error' for e in events), '离线 Pi 未唯一注册 /board')


def install(root, home):
    sp.run(['npm', 'install', '--prefix', str(root), '--save-exact', '--legacy-peer-deps', '--no-audit',
            '--no-fund', '--ignore-scripts', '--registry', REGISTRY, f'{NAME}@{NEW}'], cwd=home,
           env=isolated(home), capture_output=True, check=True, timeout=120)


def prepare():
    sri = released()
    wiring()
    require(version(LIVE) == OLD and not SLOT.exists(), '非预期起点或已有切换副本；先 check，不覆盖回滚点')
    require(LIVE.stat().st_dev == WORK.stat().st_dev, '暂存区必须和 npm 目录同一文件系统')
    before = fingerprint(LIVE)
    with tempfile.TemporaryDirectory(dir=WORK) as tmp:
        home = Path(tmp)
        staged = home / 'npm'
        # Test the filesystem and mv implementation before scheduling downtime.
        left, right = home / 'left', home / 'right'
        left.mkdir()
        right.mkdir()
        exchange(left, right)
        shutil.copytree(LIVE, staged, symlinks=True)
        install(staged, home)
        require(version(staged) == NEW, '安装版本不符')
        lock = read(staged / 'package-lock.json')['packages']
        old = read(LIVE / 'package-lock.json')['packages']
        require(lock[str(PKG)]['integrity'] == sri and lock['']['dependencies'][NAME] == NEW and
                lock[str(PKG)]['resolved'] == f'{REGISTRY}/{NAME}/-/{NAME}-{NEW}.tgz', '正式包 SRI、下载来源或锁定版本不符')
        for entries in (lock, old):
            entries.pop(str(PKG))
            entries['']['dependencies'].pop(NAME)
        a, b = (read(d / 'package.json') for d in (staged, LIVE))
        require(a['dependencies'].pop(NAME) == NEW and b['dependencies'].pop(NAME) and a == b and
                lock == old and fingerprint(staged, True) == fingerprint(LIVE, True), '涉及其他插件或依赖变化；拒绝混升')
        smoke(staged)
        require(fingerprint(LIVE) == before and released() == sri, '准备期间安装树或发布基线已变')
        plan = {OLD: before, NEW: fingerprint(staged), 'sri': sri}
        (WORK / 'plan.json').write_text(json.dumps(plan))
        staged.rename(SLOT)
    print('PREPARED：隔离安装、CLI 和 Pi /board 已通过。先排空并执行 check；尚未切换。')


def verify_pair(current):
    plan = read(WORK / 'plan.json')
    other = OLD if current == NEW else NEW
    require(current in (OLD, NEW) and SLOT.resolve() == SLOT and version(LIVE) == current and version(SLOT) == other and
            fingerprint(LIVE) == plan[current] and fingerprint(SLOT) == plan[other], '安装树漂移或方向不符，不交换')
    return plan['sri']


def stopped():
    # A supplementary guard, not proof that all launchers, SDKs and subprocesses are down.
    prefix = r'^([^ ]*/)?(node( [^ ]+)* )?([^ ]*/)?'
    entry = r'(pi|pi-tui|taskboard([.]mjs)?|pi-coding-agent/dist/(bundle/)?cli[.]js)( |$)'
    for args in (['-x', 'pi|pi-tui|taskboard|npm|npm install'], ['-f', prefix + entry]):
        rc = sp.run(['pgrep', '-u', str(os.getuid()), *args], capture_output=True).returncode
        require(rc == 1, '仍有 Pi、任务板或 npm 进程或无法检查；不要强杀')


def exchange(left, right):
    sp.run(['mv', '--exchange', '--no-copy', '-T', str(left), str(right)], check=True, timeout=15)


def switch(rollback):
    current, target = (NEW, OLD) if rollback else (OLD, NEW)
    require(not os.getenv('PI_SESSION_ID') and not os.getenv('PI_TASKBOARD_WORKER'), '须从独立终端切换')
    wiring()
    stopped()
    inspect_board()
    sri = verify_pair(current)
    if not rollback:
        require(sri == released(), '发布基线已变化')
    stopped()
    exchange(LIVE, SLOT)
    print(f'已交换，目标 {target}；先保持停机。', flush=True)
    wiring()
    verify_pair(target)
    smoke(LIVE)
    inspect_board()
    stopped()
    print(f'OK {target}：可单会话只读验收，确认后再恢复派发。')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['prepare', 'check', 'apply', 'rollback'])
    parser.add_argument('--stopped', action='store_true', help='操作者已阻止拉起并确认所有写端和子作业退出')
    args = parser.parse_args()
    if args.action == 'check':
        wiring()
        v = version(LIVE)
        print('LIVE', v, 'slot', version(SLOT) if SLOT.is_dir() else 'none')
        require(SLOT.is_dir(), '尚未 prepare；不要停 Hub')
        sri = verify_pair(v)
        if v == OLD:
            require(sri == released(), '发布基线已变化')
        inspect_board()
        print('READY' if v == OLD else 'ON-DISK 0.16.0', '仅核对磁盘和板；进程与启动源仍需人工确认。')
        return
    if args.action == 'prepare':
        released()
        WORK.mkdir(mode=0o700, parents=True, exist_ok=True)
    else:
        require(args.stopped, '必须从外部终端在全部停稳后明确传 --stopped')
    require(WORK.resolve() == WORK and WORK.stat().st_uid == os.getuid() and not WORK.stat().st_mode & 0o077, '暂存区须为私有目录')
    with (WORK / 'lock').open('a') as f:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.action == 'prepare':
            prepare()
        else:
            switch(args.action == 'rollback')


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except (OSError, ValueError, AttributeError, KeyError, TypeError, sqlite3.Error, sp.SubprocessError) as error:
        sys.exit(f'STOP: {type(error).__name__}；切换中断先 check 核实 LIVE 版本，不盲目重试或恢复服务。')
