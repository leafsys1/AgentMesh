"""Read-only profiling facts from the original authenticated participant.

No framework is imported or executed. Verification means an original process,
current source snapshot and saved readiness chain were checked. It does not
inspect a Python process's loaded-module table or establish exclusivity.
"""
from __future__ import annotations

import ast
import hashlib
import os
import posixpath
import re
import stat
import time
from pathlib import Path

from .core import CoreError, atomic_json, digest, load_json


STABLE_KEYS = ('pid', 'start_id', 'boot_id', 'container_identity')
IDENTITY_KEYS = STABLE_KEYS + ('cookie',)
LEGACY_MODULE_SHA256 = 'sha256:d6571a9c54a28d10f15af921ddaccb95ba20422483dca324473c1aeb2de50917'
LEGACY_ENVIRON_SHA256 = 'sha256:b557f303d971d2e427a22c25f54f6f25f4943de9a95bbdee1f6959b58b652046'
# Exact LF bytes of these same reviewed CRLF originals, independently compared
# with the preserved Linux source. No arbitrary source normalization is allowed.
LEGACY_MODULE_LF_SHA256 = 'sha256:a962ab8283b468d6c3f10e53527613ea79569490cfdef340f3c22ffbee6bdcc3'
LEGACY_ENVIRON_LF_SHA256 = 'sha256:0b0bb923ab563986fe8b1e068330959d249c859f6b24ae3f884df4812d457d1c'
# These exact startup sources were reviewed together. Recognition below records
# their effects and verifies the ordinary package route; a familiar filename or
# an arbitrary editable installation is never sufficient.
EDITABLE_PTH_SHA256 = 'sha256:04af2614b34f71a9231a4745144472ec531957d7ee2c572a9eda7d24bddf4994'
EDITABLE_FINDER_SHA256 = 'sha256:ba6da53493472c80eef49e7a681c47a1c229ab866a648cb538f0a68c829246c6'
EDITABLE_PACKAGE_INIT_SHA256 = 'sha256:0c6bd1b5bc75da013d49d26f7799ca36d682779293405dce1adc193b97a0e6bd'
DISTUTILS_PTH_SHA256 = 'sha256:2638ce9e2500e572a5e0de7faed6661eb569d1b696fcba07b0dd223da5f5d224'
DISTUTILS_HELPER_SHA256 = 'sha256:df81e6bcba34ee3e3952f776551fb669143b9490fdd6c4caeb32609f97e985b4'
# Direct non-builtin imports of the exact startup sources. sys/itertools are
# builtins and os is frozen in the reviewed interpreter context. This is not
# an assertion about every transitive dependency or the target module cache.
EDITABLE_DIRECT_IMPORTS = ('__future__', 'importlib', 'pathlib')
MODULE_RELATIVE = 'sglang/srt/managers/scheduler_components/profiler_manager.py'
ENVIRONMENT_KEYS = ('SGLANG_PROFILE_V2', 'SGLANG_RUST_SERVER', 'SGLANG_PLUGINS', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONSAFEPATH',
                    'PYTHONNOUSERSITE', 'PYTHONUSERBASE', 'HOME', 'PYTHONEXECUTABLE', '__PYVENV_LAUNCHER__', 'VIRTUAL_ENV',
                    'LD_PRELOAD', 'LD_AUDIT')
MAX_FILE = 4 * 1024 * 1024
MAX_STARTUP_ENTRIES = 4096
PROC_READ_CHUNK = 4096

# Exact current source bundle independently reviewed for immediate, nonstage
# Time only. It grants no auto_steps capability. Roots come from the observed
# process namespace, never from a request or from this catalogue's filenames.
CURRENT_TIME_CONTRACT_ID = 'sglang_time_immediate_v1_source_snapshot'
CURRENT_TIME_ADAPTER = 'sglang_time_immediate_v1'
CURRENT_TIME_SOURCES = {
    'srt/managers/scheduler_components/profiler_manager.py': (19383, 'sha256:5bf4828dbb4471c87cbd6c363fe1ddd211efb9bf8b4ab9bebec1de6b710af90d'),
    'srt/environ.py': (119934, 'sha256:63de05b300445e53d993be50804fc5e5d2462bfc02640799c4286a02a24076f3'),
    'srt/managers/io_struct.py': (110705, 'sha256:a1fd901e2998b0789f7ec70b032e645cde80404ec3540374d16125d84582e682'),
    'srt/entrypoints/http_server.py': (111369, 'sha256:fbaa29e4ac7ca7ac9f455dcc7690b1b1aa4da627dd2122c6d7b132f9d6bd3928'),
    'srt/managers/tokenizer_manager.py': (177535, 'sha256:b953158ee723adc90975c9f39654c2582c8bd9fe872c8c5b18a8eb13efc35afe'),
    'srt/managers/tokenizer_control_mixin.py': (42847, 'sha256:8a57a3710fac18cfdcc5b47249127ea43d44bf41d590e44ef8667ff59e3d7697'),
    'srt/managers/scheduler.py': (275739, 'sha256:40f43c414b0b7330b3f24f8cf22015937efc8dba6f676676b6e44440dd1f1a59'),
    'srt/utils/torch_npu_patch_utils.py': (540, 'sha256:dc2a5d7bc2f3ed09df93bcac3159016b0884fee42693c6f70d6c7a24b1b66a0e'),
    'srt/managers/communicator.py': (3807, 'sha256:8228691d693cc2877b23fc777866a6779c1ed8511dff0c64ad002d2c602e0552'),
    'srt/managers/scheduler_components/request_receiver.py': (12835, 'sha256:101558ad106b28d70de7a72a3159dedb11b21af6d787d8d8b1e75993e64d1a5d'),
    'srt/managers/scheduler_components/ipc_channels.py': (3192, 'sha256:ec73fc4546bb75991daf1abf5be1b4f0fc23770eebcdb704ea0973e51285699e'),
    '__init__.py': (2623, 'sha256:0c6bd1b5bc75da013d49d26f7799ca36d682779293405dce1adc193b97a0e6bd'),
    'srt/layers/dp_attention.py': (48186, 'sha256:39b70f453718db15d874bee534c9a3af0c79cfdfbf7293a9124bb8808924e5ba'),
}


def _sha(raw):
    return 'sha256:' + hashlib.sha256(raw).hexdigest()


def _stable(saved, current, *, cookie=True):
    keys = IDENTITY_KEYS if cookie else STABLE_KEYS
    return (isinstance(saved, dict) and isinstance(current, dict)
            and type(saved.get('pid')) is int and saved['pid'] > 0
            and current.get('status') == 'running'
            and all(saved.get(key) is not None and saved.get(key) == current.get(key) for key in keys))


def _read(path, limit=MAX_FILE):
    with Path(path).open('rb') as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError('bounded fact source exceeds limit')
    return raw


def _read_proc(path, limit=MAX_FILE):
    """Read complete procfs facts without a large per-read allocation request.

    Some procfs scalar handlers allocate from the requested read count rather
    than the much smaller result. Small unbuffered reads avoid that failure;
    the existing total bound and an extra-byte check still reject truncation.
    Process-namespace source files retain the ordinary ``_read`` bound.
    """
    raw = bytearray()
    with Path(path).open('rb', buffering=0) as stream:
        while True:
            chunk = stream.read(min(PROC_READ_CHUNK, limit + 1 - len(raw)))
            if not chunk:
                break
            raw.extend(chunk)
            if len(raw) > limit:
                raise ValueError('bounded fact source exceeds limit')
    return bytes(raw)


class LinuxFactCollector:
    """Procfs/filesystem collector; alternate proc roots support CPU fixtures.

    Environments are reduced to an explicit, noncredential allowlist.  The
    environment hash identifies the raw observation without persisting secrets.
    Identity is read before and after every selected process observation.
    """

    def __init__(self, proc_root='/proc'):
        self.proc_root = Path(proc_root)

    def identity(self, pid):
        if type(pid) is not int or pid <= 0:
            return {'pid': pid, 'status': 'unknown', 'detail': 'invalid_pid'}
        proc = self.proc_root / str(pid)
        try:
            stat = _read_proc(proc / 'stat').decode()
            fields = stat[stat.rfind(')') + 2:].split()
            namespaces = {key: os.readlink(proc / 'ns' / key) for key in ('pid', 'mnt')}
            cgroup = _read_proc(proc / 'cgroup').decode()
            boot = _read_proc(self.proc_root / 'sys/kernel/random/boot_id').decode().strip()
            env = _read_proc(proc / 'environ').split(b'\0')
            cookies = [value.split(b'=', 1)[1].decode() for value in env
                       if value.startswith(b'AIT_EXPERIMENT_COOKIE=')]
            if len(cookies) > 1:
                raise ValueError('duplicate process cookie')
            return {'pid': int(pid), 'start_id': fields[19], 'boot_id': boot,
                    'status': 'zombie' if fields[0] in ('Z', 'X', 'x') else 'running',
                    'process_group_id': int(fields[2]), 'session_id': int(fields[3]),
                    'container_identity': digest({'namespaces': namespaces, 'cgroup': cgroup}),
                    'cookie': cookies[0] if cookies else None}
        except (FileNotFoundError, ProcessLookupError):
            return {'pid': int(pid), 'status': 'absent'}
        except (OSError, ValueError, UnicodeError, IndexError) as exc:
            return {'pid': int(pid), 'status': 'unknown', 'detail': type(exc).__name__}

    def inventory(self, cookie):
        members = []
        issues = []
        try:
            entries = list(self.proc_root.iterdir())
        except OSError as exc:
            return [], ['process_inventory_unavailable:' + type(exc).__name__]
        for entry in entries:
            if not entry.name.isdigit():
                continue
            current = self.identity(int(entry.name))
            if current.get('cookie') == cookie:
                if current.get('status') == 'running':
                    members.append(current)
                else:
                    issues.append('cookie_process_not_running:' + entry.name)
            elif current.get('status') == 'unknown':
                # An unreadable process might be another member.  A readable
                # selected child alone does not prove a complete process set.
                issues.append('process_inventory_incomplete:' + entry.name)
        return sorted(members, key=lambda value: value['pid']), issues

    def credentials(self, pid):
        """Observe only the IDs used by site.check_enableusersite, never NSS."""
        try:
            raw = _read_proc(self.proc_root / str(pid) / 'status').decode('ascii')
            rows = {}
            for line in raw.splitlines():
                key, _, value = line.partition(':')
                if key in ('Uid', 'Gid'):
                    if key in rows:
                        raise ValueError('duplicate credential row')
                    ids = [int(item) for item in value.split()]
                    if len(ids) != 4 or any(item < 0 for item in ids):
                        raise ValueError('incomplete credential row')
                    rows[key.lower()] = ids
            if set(rows) != {'uid', 'gid'}:
                raise ValueError('missing credential rows')
            return {'status': 'observed', **rows,
                    'basis': 'target_proc_status_current_real_effective_saved_filesystem_ids'}
        except (OSError, ValueError, UnicodeError):
            return {'status': 'unknown', 'issue': 'target_credentials_unavailable'}

    def _user_site_directory(self, pid, absolute):
        """Finite startup-relevant directory snapshot, including absence."""
        if not self._startup_directory(pid, absolute):
            return {'directory': False, 'pth_names': [], 'sglang_sources': [],
                    'sitecustomize_sources': [], 'usercustomize_sources': []}
        # Older reviewed CPython minors also process dot-prefixed .pth names;
        # retain that conservative superset for the before/after observation.
        names = sorted(item.name for item in self._startup_entries(pid, absolute)
                       if item.name.endswith('.pth'))
        if not self._startup_directory(pid, absolute):
            raise ValueError('user site disappeared during enumeration')
        if len(names) > 64:
            raise ValueError('too many user site path sources')
        observed = {'directory': True, 'pth_names': names}
        for module in ('sglang', 'sitecustomize', 'usercustomize'):
            sources = self._startup_sources(pid, module, [absolute])
            if sources is None:
                raise ValueError('too many user site import candidates')
            observed[module + '_sources'] = sorted(sources)
        return observed

    def _user_site_library(self, pid, absolute):
        entries = self._startup_entries(pid, absolute)
        directory = self._startup_directory(pid, absolute)
        if not directory and entries:
            raise ValueError('user library changed during enumeration')
        versions = sorted(({'name': entry.name, 'directory': entry.is_dir()}
                           for entry in entries if entry.name.startswith('python')),
                          key=lambda row: row['name'])
        return {'directory': directory, 'potential_python_entries': versions}

    def installation_context(self, process):
        """Do not equate one resolved executable with one Python installation.

        A symlink launch can select pyvenv.cfg and its own site-packages even
        though /proc/exe is the base binary and user site is disabled.
        This source-only check never executes the target or infers sys.path.
        """
        result = {'status': 'unknown', 'sources': [], 'checks': [], 'issues': [],
                  'basis': 'observed_launch_path_and_process_namespace_pyvenv_absence'}
        env = process.get('environment') or {}
        if any((env.get(key) or {}).get('value')
               for key in ('PYTHONEXECUTABLE', '__PYVENV_LAUNCHER__')):
            result['issues'].append('installation_executable_override_unreviewed')
            return result
        launch = (process.get('argv') or [None])[0]
        if not isinstance(launch, str) or not launch.startswith('/'):
            result['issues'].append('installation_launch_path_unknown')
            return result
        pid = process['identity']['pid']
        directory = posixpath.dirname(posixpath.normpath(launch))
        for parent in (directory, posixpath.dirname(directory)):
            absolute = posixpath.join(parent, 'pyvenv.cfg')
            try:
                source, _ = self.source_file(pid, absolute)
            except FileNotFoundError:
                result['checks'].append({'kind': 'absent', 'path': absolute})
                continue
            except (OSError, ValueError) as exc:
                result['issues'].append('installation_context_unavailable:' + absolute)
                result['read_failure'] = {'path': absolute, 'type': type(exc).__name__}
                return result
            result['sources'].append(source)
            result['issues'].append('venv_installation_layout_unreviewed:' + absolute)
            return result
        result['status'] = 'observed_no_pyvenv'
        return result

    def user_site_context(self, process):
        """Static Linux user-site path superset; no endpoint sys.path/version.

        This is the same current source/exec snapshot contract as the caller,
        not a report of loaded memory. Missing HOME is unknown: pwd.getpwuid
        belongs to the target's UID namespace and NSS, not this endpoint.
        """
        result = {'status': 'unknown', 'root': None, 'roots': [], 'site_directories': [],
                  'sources': [], 'checks': [], 'issues': [],
                  'basis': 'target_exec_environment_credentials_and_process_namespace',
                  'path_scope': 'potential_user_site_root_superset; not actual minor or sys.path'}
        env = process.get('environment') or {}
        installation = self.installation_context(process)
        result['installation_context'] = installation
        for key in ('sources', 'checks', 'issues'):
            result[key].extend(installation[key])
        if installation['issues']:
            return result
        # Native admission already requires argv[1:3] == ['-m', ...]. Workers
        # may use -c; do not read an ignored environment as startup authority.
        options = iter((process.get('argv') or [])[1:])
        for option in options:
            if option in ('-c', '-m', '--') or not option.startswith('-'):
                break
            if option in ('-W', '-X'):
                next(options, None)
                continue
            if option.startswith(('-W', '-X')):
                continue
            if option.startswith('--') or any(flag in option[1:] for flag in 'EISs'):
                result['issues'].append('user_site_interpreter_flags_unreviewed')
                return result
        value = env.get('PYTHONNOUSERSITE') or {}
        if value.get('present') is False:
            disabled = False
        elif value.get('present') is True and isinstance(value.get('value'), str):
            raw = value['value']
            # CPython _Py_get_env_flag: empty is absent; valid integer zero is
            # zero; positive, negative, malformed and overflow values are >0.
            # strtol accepts leading ASCII whitespace but not trailing junk.
            disabled = bool(raw) and re.fullmatch(r'[ \t\n\r\v\f]*[+-]?0+', raw) is None
        else:
            result['issues'].append('user_site_environment_presence_unknown')
            return result
        result['python_no_user_site'] = {**value, 'disables': disabled,
            'parser': 'CPython 3.8--3.12 _Py_get_env_flag; not generic boolean'}
        if disabled:
            result.update(status='disabled', reason='observed_exec_PYTHONNOUSERSITE_flag')
            return result
        credentials = process.get('credentials') or {}
        result['credentials'] = credentials
        if credentials.get('status') != 'observed':
            result['issues'].append('user_site_target_credentials_unknown')
            return result
        pid = process['identity']['pid']
        result['checks'].append({'kind': 'user_site_credentials', 'path': '/',
                                 'credentials': credentials})
        if any(credentials[key][0] != credentials[key][1] for key in ('uid', 'gid')):
            # /proc reports current IDs. A process can change them after site
            # startup; an apparent security mismatch now does not remove a
            # user directory that was already added to sys.path then.
            result['issues'].append('user_site_startup_ids_not_established_from_current_mismatch')
            return result
        userbase = env.get('PYTHONUSERBASE') or {}
        if userbase.get('present') is not False and userbase.get('value') not in ('', None):
            result['issues'].append('user_site_explicit_userbase_unreviewed')
            return result
        home = env.get('HOME') or {}
        result['home'] = home
        if home.get('present') is not True or not isinstance(home.get('value'), str):
            result['issues'].append('user_site_HOME_missing_target_NSS_unobserved')
            return result
        if home['value'] and not home['value'].startswith('/'):
            result['issues'].append('user_site_relative_HOME_unreviewed')
            return result
        library = posixpath.normpath(posixpath.join(home['value'].rstrip('/') or '/', '.local', 'lib'))
        result['user_library'] = library
        try:
            library_state = self._user_site_library(pid, library)
            result['library_observation'] = library_state
            result['checks'].append({'kind': 'user_site_library', 'path': library,
                                     'observation': library_state})
            for version in library_state['potential_python_entries']:
                if not version['directory']:
                    continue
                root = posixpath.join(library, version['name'], 'site-packages')
                result['roots'].append(root)
                state = self._user_site_directory(pid, root)
                result.setdefault('directory_observations', []).append({'path': root, **state})
                result['checks'].append({'kind': 'user_site_directory', 'path': root, 'observation': state})
                if state['directory']:
                    result['site_directories'].append(root)
        except (OSError, ValueError):
            result['issues'].append('user_site_directory_unavailable')
            return result
        result['status'] = 'observed'
        return result

    def _startup_entries(self, pid, absolute):
        """Enumerate a finite directory; only an absent/non-directory is empty.

        Opening ENOENT is a negative observation. Errors while opening for any
        other reason, or while consuming an opened iterator, remain unknown.
        Path.glob cannot supply this distinction because it suppresses errors.
        """
        try:
            stream = os.scandir(self._inside(pid, absolute))
        except (FileNotFoundError, NotADirectoryError):
            return []
        entries = []
        with stream:
            for entry in stream:
                if len(entries) >= MAX_STARTUP_ENTRIES:
                    raise ValueError('startup directory entry bound exceeded')
                entries.append(entry)
        return entries

    def _startup_directory(self, pid, absolute):
        try:
            return stat.S_ISDIR(self._inside(pid, absolute).stat().st_mode)
        except (FileNotFoundError, NotADirectoryError):
            return False

    def _startup_file(self, pid, absolute):
        try:
            return stat.S_ISREG(self._inside(pid, absolute).stat().st_mode)
        except (FileNotFoundError, NotADirectoryError):
            return False

    def _startup_exists(self, pid, absolute):
        try:
            self._inside(pid, absolute).stat()
            return True
        except (FileNotFoundError, NotADirectoryError):
            return False


    def process(self, saved):
        pid = saved['pid']
        proc = self.proc_root / str(pid)
        before = self.identity(pid)
        facts = {'identity': before, 'status': 'unknown', 'observed_at': time.time()}
        if not _stable(saved, before):
            facts['issue'] = 'process_identity_changed_or_unavailable'
            return facts
        credentials_before = self.credentials(pid)
        try:
            raw_env = _read_proc(proc / 'environ')
            values = {}
            for pair in raw_env.split(b'\0'):
                if not pair or b'=' not in pair:
                    continue
                key, value = pair.split(b'=', 1)
                key = key.decode()
                if key not in ENVIRONMENT_KEYS:
                    continue
                if key in values:
                    raise ValueError('duplicate selected environment key')
                values[key] = value.decode()
            environment = {key: {'present': key in values, 'value': values.get(key)}
                           for key in ENVIRONMENT_KEYS}
            raw_argv = _read_proc(proc / 'cmdline')
            argv = [value.decode() for value in raw_argv.split(b'\0') if value]
            stat = _read_proc(proc / 'stat').decode()
            fields = stat[stat.rfind(')') + 2:].split()
            facts.update(executable=os.readlink(proc / 'exe'), cwd=os.readlink(proc / 'cwd'),
                         argv=argv, argv_sha256=_sha(raw_argv), ppid=int(fields[1]),
                         environment=environment, environment_sha256=_sha(raw_env),
                         environment_basis='procfs_exec_environment; runtime os.environ mutations are not observable')
        except (OSError, ValueError, UnicodeError, IndexError) as exc:
            facts['issue'] = 'process_details_unavailable:' + type(exc).__name__
            return facts
        facts['credentials'] = self.credentials(pid)
        if facts['credentials'] != credentials_before:
            facts['credentials'] = {'status': 'unknown', 'issue': 'credentials_changed_during_process_read'}
        after = self.identity(pid)
        facts['identity_after'] = after
        if not _stable(before, after):
            facts['issue'] = 'process_identity_changed_during_read'
            return facts
        facts['status'] = 'observed'
        return facts

    def _inside(self, pid, absolute):
        if not isinstance(absolute, str) or not absolute.startswith('/') or '\x00' in absolute:
            raise ValueError('absolute process-namespace path required')
        return self.proc_root / str(pid) / 'root' / absolute.lstrip('/')

    def source_file(self, pid, absolute):
        """Hash an observed file in the process mount namespace, without import."""
        path = self._inside(pid, absolute)
        raw = _read(path)
        return {'path': absolute, 'sha256': _sha(raw), 'bytes': len(raw)}, raw

    def same_path(self, pid, left, right):
        try:
            return self._inside(pid, left).resolve(strict=True) == self._inside(pid, right).resolve(strict=True)
        except (OSError, ValueError):
            return False

    def _import_shadow(self, pid, directory, stem):
        entries = self._startup_entries(pid, directory)
        if any(value.name == stem and value.is_dir() for value in entries):
            return True
        variants = [value for value in entries if value.name.startswith(stem + '.')]
        return len(variants) > 64 or any(
            value.name != stem + '.py' and posixpath.splitext(value.name)[1] in ('.so', '.pyd', '.pyc')
            for value in variants)

    def _parent_module_shadow(self, pid, directory, stem):
        variants = [value for value in self._startup_entries(pid, directory)
                    if value.name.startswith(stem + '.')]
        return len(variants) > 64 or any(
            value.is_file() and posixpath.splitext(value.name)[1] in ('.py', '.pyc', '.so', '.pyd')
            for value in variants)

    def _editable_route(self, pid, candidate, result):
        """Check ordinary priority or the exact reviewed finder-only route.

        This is filesystem/exec-context evidence under the existing snapshot
        contract, not an observation of the target's sys.meta_path or memory.
        Missing ancestors must not fall through to the hook's different source.
        """
        root = candidate['search_root']
        parents = ('sglang', 'sglang/srt', 'sglang/srt/managers',
                   'sglang/srt/managers/scheduler_components')
        checks = result['import_route_checks']
        roots = [row['path'] for row in result['search_roots']]
        expected_init = posixpath.join(root, 'sglang/__init__.py')
        if candidate.get('basis') == 'reviewed_editable_mapping':
            # An appended meta finder can route this package only when the
            # ordinary roots supply no module, package or namespace of its name.
            if self._startup_sources(pid, 'sglang', roots) != set():
                result['issues'].append('editable_top_package_source_not_unique')
                return False
            checks.append({'kind': 'ordinary_source_absent', 'module': 'sglang',
                           'path': expected_init, 'roots': roots})
        else:
            if not self._startup_source_unique(pid, 'sglang', expected_init, roots):
                result['issues'].append('editable_top_package_source_not_unique')
                return False
            checks.append({'kind': 'startup_import_source', 'module': 'sglang',
                           'path': expected_init, 'roots': roots})
        for relative in parents:
            directory = posixpath.join(root, relative)
            if not self._startup_directory(pid, directory):
                result['issues'].append('editable_package_ancestor_missing:' + directory)
                return False
            checks.append({'kind': 'directory', 'path': directory})
            parent, stem = posixpath.split(directory)
            if self._parent_module_shadow(pid, parent, stem):
                result['issues'].append('editable_package_parent_module_shadow:' + relative)
                return False
            checks.append({'kind': 'no_parent_module_shadow', 'path': parent, 'stem': stem})
            init = posixpath.join(directory, '__init__.py')
            if self._import_shadow(pid, directory, '__init__'):
                result['issues'].append('editable_package_initializer_shadow:' + directory)
                return False
            checks.append({'kind': 'no_import_shadow', 'path': directory, 'stem': '__init__'})
            try:
                source, raw = self.source_file(pid, init)
            except FileNotFoundError:
                if relative == 'sglang':
                    result['issues'].append('editable_ordinary_package_init_missing:' + directory)
                    return False
                checks.append({'kind': 'absent', 'path': init})
                continue
            result['path_sources'].append(source)
            if ((relative == 'sglang' and source['sha256'] != EDITABLE_PACKAGE_INIT_SHA256)
                    or (relative != 'sglang' and raw != b'')):
                result['issues'].append('editable_package_initializer_unreviewed:' + init)
                return False
        for relative in (MODULE_RELATIVE, 'sglang/srt/environ.py'):
            absolute = posixpath.join(root, relative)
            directory, name = posixpath.split(absolute)
            stem = name[:-3]
            if self._import_shadow(pid, directory, stem):
                result['issues'].append('editable_module_shadow:' + absolute)
                return False
            checks.append({'kind': 'no_import_shadow', 'path': directory, 'stem': stem})
        return True

    def _startup_sources(self, pid, module, roots):
        """Visible candidates; an unreadable directory is never absence."""
        candidates = set()
        for root in roots:
            entries = self._startup_entries(pid, root)
            variants = [value for value in entries if value.name.startswith(module + '.')]
            if len(variants) > 64:
                return None
            for value in variants:
                if posixpath.splitext(value.name)[1] in ('.py', '.pyc', '.so', '.pyd') and value.is_file():
                    candidates.add(posixpath.join(root, value.name))
            packages = [value for value in entries if value.name == module and value.is_dir()]
            for package in packages:
                package_path = posixpath.join(root, package.name)
                initializers = [value for value in self._startup_entries(pid, package_path)
                                if value.name.startswith('__init__.')
                                and posixpath.splitext(value.name)[1] in ('.py', '.pyc', '.so', '.pyd')
                                and value.is_file()]
                candidates.update(posixpath.join(package_path, value.name) for value in initializers)
                if not initializers:
                    candidates.add(package_path)
        return candidates

    def _startup_source_unique(self, pid, module, expected, roots):
        return self._startup_sources(pid, module, roots) == {expected}

    def _direct_imports_unshadowed(self, pid, roots):
        return all(self._startup_sources(pid, module, roots) == set()
                   for module in EDITABLE_DIRECT_IMPORTS)

    def _top_module_shadow(self, pid, root):
        variants = [value for value in self._startup_entries(pid, root)
                    if value.name.startswith('sglang.')]
        return len(variants) > 64 or any(
            value.is_file() and posixpath.splitext(value.name)[1] in ('.py', '.pyc', '.so', '.pyd')
            for value in variants)

    def _review_editable_hooks(self, pid, executable_pths, result, environment=None):
        """Admit only exact reviewed hooks and a checked possible source route."""
        editable = [value for value in executable_pths if value['sha256'] == EDITABLE_PTH_SHA256]
        if not editable:
            return set()
        recognized = set()
        mapped_packages = []
        roots = [row['path'] for row in result['search_roots']]
        if not self._direct_imports_unshadowed(pid, roots):
            result['issues'].append('editable_direct_bootstrap_import_shadow')
            return recognized
        result['import_route_checks'].append({'kind': 'no_bootstrap_import_shadow',
            'path': editable[0]['path'], 'roots': roots})
        for source in executable_pths:
            if source['sha256'] == EDITABLE_PTH_SHA256:
                # The exact pth is an import followed by that module.install().
                _, raw = self.source_file(pid, source['path'])
                tree = ast.parse(raw.decode())
                module = tree.body[0].names[0].name
                path = posixpath.join(posixpath.dirname(source['path']), module + '.py')
                finder, finder_raw = self.source_file(pid, path)
                result['path_sources'].append(finder)
                if finder['sha256'] != EDITABLE_FINDER_SHA256:
                    result['issues'].append('editable_finder_unreviewed:' + path)
                    continue
                if not self._startup_source_unique(pid, module, path, roots):
                    result['issues'].append('startup_import_source_not_unique_or_expected:' + module)
                    continue
                result['import_route_checks'].append({'kind': 'startup_import_source',
                    'module': module, 'path': path, 'roots': roots})
                assignments = {node.target.id: node.value for node in ast.parse(finder_raw.decode()).body
                               if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name)}
                mapping = ast.literal_eval(assignments['MAPPING'])
                namespaces = ast.literal_eval(assignments['NAMESPACES'])
                package = mapping.get('sglang') if isinstance(mapping, dict) else None
                if (not isinstance(mapping, dict) or set(mapping) != {'sglang'} or not isinstance(package, str)
                        or not package.startswith('/') or '\x00' in package
                        or posixpath.normpath(package) != package
                        or posixpath.basename(package) != 'sglang'):
                    result['issues'].append('editable_mapping_layout_unreviewed')
                    continue
                mapped_packages.append(package)
                result['import_hook_evidence'].append({'pth': source, 'finder': finder,
                    'mapping': mapping, 'namespace_count': len(namespaces),
                    'namespace_mapping_digest': digest(namespaces),
                    'effect': 'Append meta finder, namespace path hook and path placeholder after existing entries; no arbitrary hook interpretation',
                    'basis': 'Exact reviewed source effects plus checked filesystem route; target sys.meta_path and loaded memory not inspected'})
                recognized.add(source['path'])
            elif source['sha256'] == DISTUTILS_PTH_SHA256:
                path = posixpath.join(posixpath.dirname(source['path']), '_distutils_hack/__init__.py')
                helper, _ = self.source_file(pid, path)
                result['path_sources'].append(helper)
                if helper['sha256'] != DISTUTILS_HELPER_SHA256:
                    result['issues'].append('import_precedence_helper_unreviewed:' + path)
                elif not self._startup_source_unique(pid, '_distutils_hack', path, roots):
                    result['issues'].append('startup_import_source_not_unique_or_expected:_distutils_hack')
                else:
                    result['import_route_checks'].append({'kind': 'startup_import_source',
                        'module': '_distutils_hack', 'path': path, 'roots': roots})
                    result['import_hook_evidence'].append({'pth': source, 'helper': helper,
                        'effect': 'Prepend DistutilsMetaFinder; exact reviewed find_spec returns None for sglang and its children'})
                    recognized.add(source['path'])
        for source in executable_pths:
            if source['path'] not in recognized:
                result['issues'].append('unreviewed_executable_pth_with_editable_hook:' + source['path'])
        if len(editable) != 1:
            result['issues'].append('editable_import_hook_not_unique')
        if (not result['candidates'] and len(editable) == 1
                and len(mapped_packages) == 1 and len(recognized) == len(executable_pths)):
            # The exact reviewed finder can route this literal MAPPING target.
            # Do not add its parent to ordinary roots or call it observed sys.path.
            root = posixpath.dirname(mapped_packages[0])
            try:
                module, _ = self.source_file(pid, posixpath.join(root, MODULE_RELATIVE))
                candidate = {'module': module, 'search_root': root,
                             'basis': 'reviewed_editable_mapping',
                             'reviewed_module': module['sha256'] in (LEGACY_MODULE_SHA256, LEGACY_MODULE_LF_SHA256)}
                source, raw = self.source_file(pid, posixpath.join(root, 'sglang/srt/environ.py'))
                candidate['environment_source'] = source
                candidate['profile_v2'] = profile_v2_evidence(environment or {}, source, raw)
                candidate['version'] = self.version(pid, root)
                if candidate['version'].get('status') != 'candidate':
                    result['issues'].append('editable_mapping_version_not_established')
                for stem in ('version', '_version'):
                    if self._import_shadow(pid, mapped_packages[0], stem):
                        result['issues'].append('editable_mapping_version_import_shadow:' + stem)
                    result['import_route_checks'].append(
                        {'kind': 'no_import_shadow', 'path': mapped_packages[0], 'stem': stem})
                result['candidates'].append(candidate)
                result['source_resolution_basis'] = 'observed_native_exec_context_and_exact_reviewed_editable_finder_static_mapping'
            except (OSError, ValueError):
                result['issues'].append('editable_mapped_source_unavailable')
        if len(result['candidates']) != 1:
            result['issues'].append('editable_ordinary_source_not_unique')
        elif recognized and self._editable_route(pid, result['candidates'][0], result):
            return recognized
        return set()

    def import_route_unchanged(self, pid, checks):
        for check in checks:
            path = self._inside(pid, check['path'])
            if check['kind'] == 'user_site_credentials' and self.credentials(pid) != check['credentials']:
                return False
            if check['kind'] == 'user_site_library' and self._user_site_library(pid, check['path']) != check['observation']:
                return False
            if check['kind'] == 'user_site_directory' and self._user_site_directory(pid, check['path']) != check['observation']:
                return False
            if check['kind'] == 'startup_module_absent' and self._startup_sources(pid, check['module'], [check['path']]) != set():
                return False
            if ((check['kind'] == 'directory' and not self._startup_directory(pid, check['path']))
                    or (check['kind'] == 'absent' and self._startup_exists(pid, check['path']))
                    or (check['kind'] == 'no_import_shadow'
                        and self._import_shadow(pid, check['path'], check['stem']))
                    or (check['kind'] == 'no_parent_module_shadow'
                        and self._parent_module_shadow(pid, check['path'], check['stem']))
                    or (check['kind'] == 'startup_import_source'
                        and not self._startup_source_unique(pid, check['module'], check['path'], check['roots']))
                    or (check['kind'] == 'ordinary_source_absent'
                        and self._startup_sources(pid, check['module'], check['roots']) != set())
                    or (check['kind'] == 'no_top_module_shadow' and self._top_module_shadow(pid, check['path']))):
                return False
            if check['kind'] == 'no_bootstrap_import_shadow' and not self._direct_imports_unshadowed(pid, check['roots']):
                return False
        return True

    def source_candidates(self, process):
        """Find candidates from real cwd/PYTHONPATH and executable installation.

        These are deliberately not reported as ``sys.path``.  Site processing,
        editable installations, package init code, import hooks and mutations
        of already imported modules are not observable through this interface.
        """
        result = {'status': 'unknown', 'source_resolution_basis': 'observed_native_executable_cwd_PYTHONPATH_installation_and_saved_readiness',
                  'search_roots': [], 'installation_paths': [], 'path_sources': [], 'candidates': [], 'issues': [],
                  'import_hook_evidence': [], 'import_route_checks': []}
        argv = process.get('argv', [])
        if (len(argv) < 3 or argv[1:3] != ['-m', 'sglang.launch_server']
                or not Path(process.get('executable', '')).name.startswith('python')):
            result['issues'].append('not_observed_native_sglang_launch')
            return result
        pid = process['identity']['pid']
        env = process.get('environment', {})
        cwd = process.get('cwd')
        roots = [(cwd, 'process_cwd')]
        pythonpath = (env.get('PYTHONPATH') or {}).get('value')
        if pythonpath is not None:
            for value in pythonpath.split(':'):
                root = posixpath.normpath(posixpath.join(cwd, value)) if cwd else None
                roots.append((root, 'process_PYTHONPATH'))
        user_site = self.user_site_context(process)
        result['user_site'] = user_site
        result['issues'].extend(user_site['issues'])
        result['path_sources'].extend(user_site['sources'])
        result['import_route_checks'].extend(user_site['checks'])
        # Potential roots are a conservative superset, not actual sys.path.
        roots.extend((root, 'process_potential_user_site') for root in user_site['roots'])
        result['installation_paths'].extend(user_site['site_directories'])
        executable = process.get('executable', '')
        prefixes = [posixpath.dirname(posixpath.dirname(executable))]
        pythonhome = (env.get('PYTHONHOME') or {}).get('value')
        for key in ('PYTHONHOME', 'PYTHONSAFEPATH', 'PYTHONUSERBASE', 'VIRTUAL_ENV', 'LD_PRELOAD', 'LD_AUDIT'):
            if (env.get(key) or {}).get('value'):
                result['issues'].append('explicit_startup_override:' + key)
        if pythonhome:
            prefixes.extend(pythonhome.split(':'))
        # Record available installation paths; do not substitute the endpoint
        # interpreter or execute the target executable to guess sys.path.
        for prefix in dict.fromkeys(prefixes):
            if not prefix or not prefix.startswith('/'):
                continue
            try:
                for lib in ('lib', 'lib64'):
                    for version in sorted(self._startup_entries(pid, posixpath.join(prefix, lib)), key=lambda value: value.name):
                        if not re.match(r'python[0-9]', version.name) or not version.is_dir():
                            continue
                        for suffix in ('site-packages', 'dist-packages'):
                            absolute = posixpath.join(prefix, lib, version.name, suffix)
                            if self._startup_directory(pid, absolute):
                                result['installation_paths'].append(absolute)
                                roots.append((absolute, 'executable_installation_candidate'))
            except (OSError, ValueError):
                result['issues'].append('installation_paths_unavailable')
        executable_pths = []
        import_overrides = []
        for installation in result['installation_paths']:
            try:
                path_files = sorted((value for value in self._startup_entries(pid, installation)
                                     if value.name.endswith('.pth')), key=lambda value: value.name)
                if len(path_files) > 64:
                    raise ValueError('too many installation path sources')
                for path_file in path_files:
                    absolute = posixpath.join(installation, path_file.name)
                    source, raw = self.source_file(pid, absolute)
                    result['path_sources'].append(source)
                    if raw.startswith(b'\xef\xbb\xbf'):
                        raise ValueError('Unreviewed version-dependent BOM path source')
                    text = raw.decode()
                    if any(separator in text for separator in '\v\f\x1c\x1d\x1e\x85\u2028\u2029'):
                        result['issues'].append('unreviewed_pth_line_separator:' + absolute)
                        continue
                    for line in text.splitlines():
                        if not line.strip() or line.startswith('#'):
                            continue
                        if line.startswith(('import ', 'import\t')):
                            if source not in executable_pths:
                                executable_pths.append(source)
                            if (installation in user_site['site_directories']
                                    or any(token in line for token in ('sglang', '__editable__', 'sys.path', 'meta_path'))):
                                import_overrides.append(absolute)
                        else:
                            added = posixpath.normpath(posixpath.join(installation, line.rstrip()))
                            if installation in user_site['site_directories']:
                                try:
                                    mode = self._inside(pid, added).stat().st_mode
                                except FileNotFoundError:
                                    continue
                                if not stat.S_ISDIR(mode):
                                    result['issues'].append('user_site_non_directory_pth_path_unreviewed:' + added)
                                    continue
                            roots.append((added, 'installation_pth_path'))
            except (OSError, ValueError, UnicodeError):
                result['issues'].append('installation_path_source_unavailable')
        seen = set()
        for root, basis in roots:
            if not root or not root.startswith('/') or root in seen:
                continue
            seen.add(root)
            result['search_roots'].append({'path': root, 'basis': basis})
            for override in ('sitecustomize', 'usercustomize'):
                if self._startup_sources(pid, override, [root]) != set():
                    result['issues'].append('explicit_startup_override:' + override)
                else:
                    result['import_route_checks'].append({'kind': 'startup_module_absent', 'path': root, 'module': override})
            absolute = posixpath.join(root, MODULE_RELATIVE)
            try:
                module, _ = self.source_file(pid, absolute)
            except FileNotFoundError:
                if self._startup_file(pid, posixpath.join(root, 'sglang/__init__.py')):
                    result['issues'].append('package_without_profiler_source:' + root)
                continue
            except (OSError, ValueError):
                result['issues'].append('candidate_source_unreadable:' + absolute)
                continue
            candidate = {'module': module, 'search_root': root, 'basis': basis,
                         'reviewed_module': module['sha256'] in (LEGACY_MODULE_SHA256,LEGACY_MODULE_LF_SHA256)}
            try:
                source, raw = self.source_file(pid, posixpath.join(root, 'sglang/srt/environ.py'))
                candidate['environment_source'] = source
                candidate['profile_v2'] = profile_v2_evidence(process['environment'], source, raw)
            except (OSError, ValueError):
                candidate['profile_v2'] = {'status': 'unknown', 'issue': 'environment_source_unavailable'}
            candidate['version'] = self.version(pid, root)
            result['candidates'].append(candidate)
        for root in result['search_roots']:
            if self._top_module_shadow(pid, root['path']):
                result['issues'].append('top_level_sglang_module_conflict:' + root['path'])
            result['import_route_checks'].append({'kind': 'no_top_module_shadow', 'path': root['path']})
        try:
            recognized = self._review_editable_hooks(pid, executable_pths, result, process['environment'])
        except (OSError, ValueError, UnicodeError, SyntaxError, KeyError, IndexError, AttributeError):
            recognized = set()
            result['issues'].append('editable_import_evidence_unavailable')
        result['issues'].extend('explicit_import_path_override:' + path
                                for path in import_overrides if path not in recognized)
        if not result['candidates']:
            result['issues'].append('backend_source_not_located')
        elif len(result['candidates']) > 1:
            result['issues'].append('multiple_backend_source_candidates')
        if len(result['candidates']) == 1 and not result['issues']:
            result['status'] = 'observed_source_snapshot'
        return result

    def version(self, pid, root):
        """Prefer a literal package version, otherwise record distribution metadata."""
        sources = []
        for relative in ('sglang/_version.py', 'sglang/version.py'):
            try:
                source, raw = self.source_file(pid, posixpath.join(root, relative))
                sources.append(source)
                tree = ast.parse(raw.decode())
                for node in ast.walk(tree):
                    if not isinstance(node, (ast.Assign, ast.AnnAssign)):
                        continue
                    targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                    if (any(isinstance(target, ast.Name) and target.id == '__version__' for target in targets)
                            and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)):
                        # A literal in a fallback branch does not prove the
                        # runtime version. Only a top-level assignment counts.
                        if node in tree.body:
                            return {'status': 'candidate', 'value': node.value.value,
                                    'basis': 'package_top_level_literal', 'source': source}
            except (OSError, ValueError, UnicodeError, SyntaxError):
                continue
        try:
            directory = self._inside(pid, root)
            metadata_files = list(directory.glob('sglang-*.dist-info/METADATA'))
            if len(metadata_files) == 1:
                absolute = posixpath.join(root, metadata_files[0].parent.name, 'METADATA')
                source, raw = self.source_file(pid, absolute)
                lines = raw.decode().splitlines()
                names = [line[6:] for line in lines if line.startswith('Name: ')]
                versions = [line[9:] for line in lines if line.startswith('Version: ')]
                if len(names) == len(versions) == 1 and names[0].lower() == 'sglang':
                    return {'status': 'candidate', 'value': versions[0],
                            'basis': 'installation_distribution_metadata', 'source': source}
        except (OSError, ValueError, UnicodeError):
            pass
        return {'status': 'unknown', 'sources': sources, 'issue': 'actual_version_not_observable'}


def _reviewed_bool_environment(environment, source, raw, field, reviewed_sha256):
    """Parse one explicitly reviewed EnvBool(False); no global hash widening."""
    value = environment.get(field) or {}
    result = {'status': 'unknown', 'present': value.get('present'), 'raw_value': value.get('value'),
              'source': source, 'default': None, 'value': None,
              'basis': 'procfs_exec_environment_and_current_source; runtime environment mutation unobserved'}
    if source.get('sha256') != _sha(raw) or source.get('sha256') not in reviewed_sha256:
        result['issue'] = 'unreviewed_environment_semantics'
        return result
    result.update(default=False, default_source={'path': source['path'], 'sha256': source['sha256'],
                  'declaration': field + ' = EnvBool(False)',
                  'parser': 'EnvBool.parse', 'missing_or_invalid': 'EnvField.get uses _resolve_default'})
    if value.get('present') is False:
        result.update(status='observed_exec_value', value=False, value_basis='reviewed_missing_default')
    elif value.get('present') is True and isinstance(value.get('value'), str):
        lowered = value['value'].lower()
        if lowered in ('true', '1', 'yes', 'y'):
            result.update(status='observed_exec_value', value=True, value_basis='reviewed_boolean_parser')
        elif lowered in ('false', '0', 'no', 'n'):
            result.update(status='observed_exec_value', value=False, value_basis='reviewed_boolean_parser')
        else:
            result.update(status='observed_exec_value', value=False, value_basis='reviewed_invalid_default',
                          invalid_value=True)
    else:
        result['issue'] = 'process_environment_presence_unavailable'
    return result


def profile_v2_evidence(environment, source, raw):
    """Original legacy-auto parser/catalogue; current-Time hashes stay separate."""
    return _reviewed_bool_environment(environment, source, raw, 'SGLANG_PROFILE_V2',
                                     (LEGACY_ENVIRON_SHA256, LEGACY_ENVIRON_LF_SHA256))


def _current_time_evidence(collector, native, candidate, processes, info):
    """Observe the exact Time bundle in the already checked process source root.

    This adds capability facts; it does not remove any common/legacy issue or
    observe loaded Python memory. HTTP acknowledgements establish no rank end.
    """
    issues = []; sources = []; environment = []
    result = {'status': 'unknown', 'contract_id': CURRENT_TIME_CONTRACT_ID,
              'adapter': CURRENT_TIME_ADAPTER, 'source_refs': sources,
              'issues': issues, 'profile_v2': None, 'environment': environment,
              'ack_meaning': 'transport only; native full-scope evidence required'}
    if not native or not candidate:
        issues.append('time_unique_observed_native_source_required')
        return result
    root = candidate.get('search_root'); package = posixpath.join(root or '', 'sglang')
    module_key = MODULE_RELATIVE.removeprefix('sglang/')
    module = candidate.get('module') or {}; env_source = candidate.get('environment_source') or {}
    pair = (CURRENT_TIME_SOURCES[module_key][1], CURRENT_TIME_SOURCES['srt/environ.py'][1])
    if ((module.get('sha256'), env_source.get('sha256')) != pair
            or module.get('path') != posixpath.join(package, module_key)
            or env_source.get('path') != posixpath.join(package, 'srt/environ.py')):
        issues.append('time_unreviewed_module_environment_pair')
        return result
    pid = native['identity']['pid']; env_raw = None
    for relative, (expected_bytes, expected_sha) in CURRENT_TIME_SOURCES.items():
        absolute = posixpath.join(package, relative)
        directory, name = posixpath.split(absolute)
        try:
            if collector._import_shadow(pid, directory, name[:-3]):
                issues.append('time_source_import_shadow:' + relative)
            ref, raw = collector.source_file(pid, absolute)
            sources.append({**ref, 'relative_path': relative, 'source_root': root,
                            'package_root': package})
            if ref.get('bytes') != expected_bytes or ref.get('sha256') != expected_sha:
                issues.append('time_source_fingerprint_differs:' + relative)
            if relative == 'srt/environ.py':
                env_raw = raw
        except (OSError, ValueError):
            issues.append('time_source_unavailable:' + relative)
    if env_raw is not None:
        for process in processes:
            if process.get('status') != 'observed':
                continue
            observed = process.get('environment') or {}
            v2 = _reviewed_bool_environment(observed, env_source, env_raw,
                                            'SGLANG_PROFILE_V2', (pair[1],))
            rust = _reviewed_bool_environment(observed, env_source, env_raw,
                                              'SGLANG_RUST_SERVER', (pair[1],))
            environment.append({'identity': process['identity'], 'profile_v2': v2,
                                'rust_server': rust, 'basis': process.get('environment_basis')})
            process_pid = str(process['identity']['pid'])
            if v2.get('value') is not False:
                issues.append('time_process_profile_v2_false_not_established:' + process_pid)
            if rust.get('value') is not False:
                issues.append('time_python_frontend_not_established:' + process_pid)
        result['profile_v2'] = False if environment and all(item['profile_v2'].get('value') is False for item in environment) else None
    else:
        issues.append('time_environment_semantics_unavailable')
    args = info.get('server_args', info) if isinstance(info, dict) else {}
    if not isinstance(args, dict):
        args = {}
    tp = args.get('tp_size', args.get('tensor_parallel_size')); nn = args.get('nnodes')
    if type(tp) is not int or tp <= 0 or type(nn) is not int or nn <= 0 or tp % nn:
        issues.append('time_pure_tp_topology_not_established')
    for key in ('dp_size', 'pp_size', 'attn_dp_size', 'attn_cp_size', 'dcp_size', 'tokenizer_worker_num'):
        if type(args.get(key)) is not int or args[key] != 1:
            issues.append('time_unsupported_or_unknown_topology:' + key)
    ep = args.get('ep_size', args.get('moe_ep_size'))
    if type(ep) is not int or ep != 1:
        issues.append('time_unsupported_or_unknown_topology:ep_size')
    if args.get('enable_dp_attention') is not False:
        issues.append('time_attention_dp_disabled_not_established')
    if 'elastic_ep_backend' not in args or args['elastic_ep_backend'] is not None:
        issues.append('time_fixed_topology_not_established')
    result['topology'] = {key: args.get(key) for key in (
        'tp_size', 'nnodes', 'dp_size', 'pp_size', 'ep_size', 'attn_dp_size',
        'attn_cp_size', 'dcp_size', 'tokenizer_worker_num', 'enable_dp_attention', 'elastic_ep_backend')}
    # No new broad import-hook rule: retain source_candidates' reviewed startup
    # proof, and recheck each newly admitted module shadow plus exact file bytes.
    for source in sources:
        try:
            ref, _ = collector.source_file(pid, source['path'])
            directory, name = posixpath.split(source['path'])
            if (ref.get('sha256') != source['sha256'] or ref.get('bytes') != source['bytes']
                    or collector._import_shadow(pid, directory, name[:-3])):
                issues.append('time_source_changed_during_observation:' + source['relative_path'])
        except (OSError, ValueError):
            issues.append('time_source_disappeared_during_observation:' + source['relative_path'])
    result['issues'] = list(dict.fromkeys(issues))
    return result


def _owner(manifest, issues):
    value = manifest.get('profiling_owner')
    if not isinstance(value, dict):
        issues.append('profiling_owner_missing')
        return None
    for key in ('experiment_id', 'request_digest'):
        if not isinstance(value.get(key), str) or not value[key] or value[key] != manifest.get(key):
            issues.append('profiling_owner_' + key + '_differs')
    for key in ('measurement_operation_id', 'task_id', 'scope_digest'):
        if not isinstance(value.get(key), str) or not value[key]:
            issues.append('profiling_owner_' + key + '_missing')
    controller = value.get('controller_identity')
    if (not isinstance(controller, dict) or any(controller.get(key) is None for key in STABLE_KEYS)
            or type(controller.get('pid')) is not int or controller['pid'] <= 0):
        issues.append('profiling_owner_controller_identity_incomplete')
    # A manifest declaration plus a worker is not an exclusivity grant.  The
    # coordinator compares this to the current task's normal control chain.
    return value


def inspect_profiling(store, operation_id, *, collector=None):
    """Collect facts for a saved service; never accept claimed backend/owner input."""
    collector = collector or LinuxFactCollector()
    path = store.path(operation_id)
    # Common observations and capability admission have distinct producers.
    # Never obtain Time success by removing strings from the legacy issue list.
    issues = []
    auto_issues = []
    facts = {'status': 'unknown', 'operation_id': operation_id,
             'node': store.binding['node'], 'container': store.binding['container'],
             'container_identity': store.binding.get('container_identity'),
             'storage_identity': store.storage_identity, 'manifest_digest': None,
             'observed_at': time.time(), 'child': None, 'ownership': None,
             'backend_contract': None,
             'backend': {'adapter': None, 'module_sha256': None, 'path': None,
                         'version': None, 'profile_v2': None, 'environment': []},
             'processes': [], 'runtime_config': None, 'issues': issues, 'sources': []}

    def saved(relative, required=True):
        source_path = path / relative
        try:
            raw = _read(source_path)
            value = load_json(source_path)
            if not isinstance(value, dict):
                raise ValueError('saved fact is not an object')
            facts['sources'].append({'path': str(source_path), 'sha256': _sha(raw), 'bytes': len(raw)})
            return value
        except (CoreError, OSError, ValueError):
            if required:
                issues.append('original_' + relative + '_unavailable')
            return {}

    manifest = saved('request.json')
    dispatch = saved('dispatch.json')
    state = saved('state.json')
    launch = saved('child-intent.json')
    md = digest(manifest) if manifest else None
    facts['manifest_digest'] = md
    facts.update({key: manifest.get(key) for key in ('participant_id', 'group_id', 'role') if key in manifest})
    facts['ownership'] = _owner(manifest, issues)
    if manifest.get('operation_id') != operation_id or manifest.get('kind') != 'sglang':
        issues.append('original_operation_is_not_selected_sglang_service')
    if manifest.get('storage_identity') != store.storage_identity:
        issues.append('manifest_storage_pin_missing_or_differs')
    for key in ('node', 'container'):
        if manifest.get(key) != store.binding.get(key):
            issues.append('manifest_' + key + '_missing_or_differs')
    for label, value in (('dispatch', dispatch), ('state', state), ('child_intent', launch)):
        if value.get('operation_id') != operation_id or not md or value.get('manifest_digest') != md:
            issues.append(label + '_original_manifest_binding_differs')
    if dispatch.get('storage_identity') != store.storage_identity or dispatch.get('binding_digest') != store.binding_digest:
        issues.append('dispatch_storage_or_endpoint_binding_differs')
    try:
        receipt_path = store.receipt_path(operation_id)
        raw = _read(receipt_path)
        receipt = load_json(receipt_path)
        facts['sources'].append({'path': str(receipt_path), 'sha256': _sha(raw), 'bytes': len(raw)})
        if (receipt.get('operation_id') != operation_id or receipt.get('manifest_digest') != md
                or receipt.get('storage_identity') != store.storage_identity):
            issues.append('accepted_receipt_binding_differs')
    except (CoreError, OSError, ValueError, AttributeError):
        issues.append('accepted_receipt_unavailable')
    worker = dispatch.get('identity') if isinstance(dispatch.get('identity'), dict) else {}
    if not _stable(worker, state.get('worker') or {}):
        issues.append('state_worker_differs_from_original_dispatch')
    if not _stable(worker, collector.identity(worker.get('pid', 0))):
        issues.append('original_worker_not_stable_running')
    facts['worker'] = {'saved': worker, 'observation': collector.identity(worker.get('pid', 0))}
    child = state.get('child') if isinstance(state.get('child'), dict) else {}
    current = collector.identity(child.get('pid', 0))
    facts['child'] = {'saved': child, 'observation': current}
    if (not _stable(child, current) or child.get('container_identity') != store.binding.get('container_identity')
            or not launch.get('cookie') or child.get('cookie') != launch.get('cookie')):
        issues.append('original_child_not_stable_or_original_cookie_differs')
    cookie = launch.get('cookie')
    if isinstance(cookie, str) and cookie:
        members, inventory_issues = collector.inventory(cookie)
        issues.extend(inventory_issues)
        if not any(_stable(child, member) for member in members):
            issues.append('original_child_missing_from_process_inventory')
        for member in members:
            process = collector.process(member)
            facts['processes'].append(process)
            if process.get('status') != 'observed':
                issues.append('process_details_unknown:' + str(member['pid']))
            if member.get('container_identity') != store.binding.get('container_identity'):
                issues.append('process_container_differs:' + str(member['pid']))
        after, after_issues = collector.inventory(cookie)
        issues.extend(after_issues)
        if ({tuple(value.get(key) for key in IDENTITY_KEYS) for value in members}
                != {tuple(value.get(key) for key in IDENTITY_KEYS) for value in after}):
            issues.append('process_inventory_changed_during_observation')
    native = [value for value in facts['processes'] if value.get('status') == 'observed'
              and value.get('argv', [])[1:3] == ['-m', 'sglang.launch_server']]
    indexed = {value['identity']['pid']: value for value in facts['processes']}
    selected_argv = manifest.get('argv')
    launch_argv = launch.get('argv')
    root_process = indexed.get(child.get('pid')) or {}
    if (not isinstance(selected_argv, list) or len(selected_argv) < 3
            or selected_argv[1:3] != ['-m', 'sglang.launch_server']
            or not isinstance(launch_argv, list) or len(launch_argv) != len(selected_argv) + 4
            or launch_argv[1:3] != ['--signal=TERM', '--kill-after=2']
            or not isinstance(launch_argv[3], str) or not launch_argv[3].endswith('s')
            or launch_argv[4:] != selected_argv
            or root_process.get('argv') != launch_argv
            or not collector.same_path(child.get('pid', 0), root_process.get('executable'), launch_argv[0])):
        issues.append('actual_child_command_differs_from_original_intent')
    if len(native) != 1:
        issues.append('native_launch_process_not_unique')
    for process in native:
        pid = process['identity']['pid']
        if (process.get('argv') != selected_argv or not selected_argv
                or not collector.same_path(pid, process.get('executable'), selected_argv[0])):
            issues.append('native_launch_command_or_interpreter_differs')
        if process.get('cwd') != manifest.get('cwd', str(path)):
            issues.append('native_process_cwd_differs_from_original_manifest')
        cursor = pid
        visited = set()
        while cursor != child.get('pid') and cursor not in visited and cursor in indexed:
            visited.add(cursor)
            cursor = indexed[cursor].get('ppid')
        if cursor != child.get('pid'):
            issues.append('native_process_not_descendant_of_original_child')
    origins = []
    for process in native:
        try:
            origin = collector.source_candidates(process)
        except (OSError, ValueError, UnicodeError):
            origin = {'status': 'unknown', 'candidates': [],
                      'issues': ['backend_source_observation_unavailable']}
        origins.append({'identity': process['identity'], **origin})
        issues.extend(origin['issues'])
    facts['backend']['source_observations'] = origins
    candidates = [candidate for origin in origins for candidate in origin.get('candidates', [])]
    facts['backend']['candidates'] = candidates
    if not native:
        issues.append('native_sglang_launch_process_not_observed')
    if any(not candidate.get('reviewed_module') for candidate in candidates):
        auto_issues.append('unreviewed_backend_source')
    if not candidates or any(candidate.get('profile_v2', {}).get('value') is not False for candidate in candidates):
        auto_issues.append('profile_v2_false_not_established')
    ready = saved('ready-proof.json')
    info = None
    if ready:
        if ready.get('operation_id') == operation_id and ready.get('manifest_digest') == md and ready.get('ready') is True:
            proof = ready.get('proof') if isinstance(ready.get('proof'), dict) else {}
            info = proof.get('server_info')
            if isinstance(info, dict):
                facts['runtime_config'] = {'server_info': info, 'source': str(path / 'ready-proof.json'),
                                           'basis': 'saved_original_readiness_proof; current configuration is not reprobed'}
                listeners = proof.get('listener_ownership')
                if (not isinstance(listeners, list) or not listeners
                        or any(not isinstance(listener, dict)
                               or not _stable(listener, (indexed.get(listener.get('pid')) or {}).get('identity'), cookie=False)
                               for listener in listeners)):
                    issues.append('saved_readiness_listener_is_not_current_original_process')
            else:
                issues.append('saved_readiness_server_info_missing')
        else:
            issues.append('saved_readiness_binding_differs')
    version = info.get('version') if isinstance(info, dict) else None
    if not isinstance(version, str) or not version:
        issues.append('saved_readiness_backend_version_missing')
    current_time = None
    if len(candidates) == 1:
        candidate = candidates[0]
        package_version = candidate.get('version') or {}
        if package_version.get('status') == 'candidate' and package_version.get('value') != version:
            issues.append('package_version_conflicts_with_original_readiness')
        elif not package_version.get('source') and not package_version.get('sources'):
            issues.append('package_version_source_missing')
        module = candidate['module']
        environment_source = candidate.get('environment_source') or {}
        try:
            environment_raw = collector.source_file(native[0]['identity']['pid'], environment_source['path'])[1]
        except (OSError, ValueError, KeyError):
            environment_raw = b''
            issues.append('backend_environment_source_disappeared_during_observation')
        for process in facts['processes']:
            if process.get('status') != 'observed':
                continue
            env_fact = profile_v2_evidence(process.get('environment') or {}, environment_source,
                                          environment_raw)
            facts['backend']['environment'].append({'identity': process['identity'],
                'values': process.get('environment'), 'profile_v2': env_fact,
                'basis': process.get('environment_basis')})
            if env_fact.get('value') is not False:
                auto_issues.append('process_profile_v2_false_not_established:' + str(process['identity']['pid']))
            if Path(process.get('executable', '')).name.startswith('python'):
                worker_user_site = collector.user_site_context(process)
                facts['backend']['environment'][-1]['user_site'] = worker_user_site
                pid = process['identity']['pid']
                if (not collector.same_path(pid, process.get('executable'), native[0].get('executable'))
                        or process.get('cwd') != native[0].get('cwd')
                        or any(process['environment'].get(key) != native[0]['environment'].get(key)
                               for key in ('PYTHONPATH', 'PYTHONHOME', 'PYTHONSAFEPATH', 'PYTHONUSERBASE'))
                        or worker_user_site != origins[0].get('user_site')):
                    issues.append('python_worker_source_context_differs:' + str(pid))
        facts['backend'].update(module_sha256=module['sha256'], path=module['path'], version=version,
                                profile_v2=candidate.get('profile_v2', {}).get('value'),
                                source_resolution_basis=origins[0]['source_resolution_basis'],
                                version_source={'saved_readiness': str(path / 'ready-proof.json'),
                                                'package': package_version})
        # Admit no new source before collecting it. The original common
        # module/env/import-route rechecks below bracket this extra Time read.
        current_time = _current_time_evidence(
            collector, native[0] if len(native) == 1 else None,
            candidate, facts['processes'], info)
        # Recheck source bytes after the process/ready observations. Current
        # source identity is not a claim about Python module memory.
        version_sources = package_version.get('sources', [])
        if package_version.get('source'):
            version_sources = version_sources + [package_version['source']]
        for source in [module, environment_source] + version_sources:
            if not source.get('path'):
                continue
            try:
                observed_source, _ = collector.source_file(native[0]['identity']['pid'], source['path'])
                if observed_source['sha256'] != source['sha256']:
                    issues.append('backend_source_changed_during_observation')
            except (OSError, ValueError):
                issues.append('backend_source_disappeared_during_observation')
        for origin in origins:
            for source in origin.get('path_sources', []):
                try:
                    observed_source, _ = collector.source_file(origin['identity']['pid'], source['path'])
                    if observed_source['sha256'] != source['sha256']:
                        issues.append('installation_path_source_changed_during_observation')
                except (OSError, ValueError):
                    issues.append('installation_path_source_disappeared_during_observation')
            try:
                if (origin.get('import_route_checks') and not collector.import_route_unchanged(
                        origin['identity']['pid'], origin['import_route_checks'])):
                    issues.append('backend_import_route_changed_during_observation')
            except (OSError, ValueError):
                issues.append('backend_import_route_unavailable_after_observation')
    elif candidates:
        issues.append('backend_source_resolution_not_unique')
    if not facts['backend']['environment']:
        facts['backend']['environment'] = [
            {'identity': process['identity'], 'values': process.get('environment'),
             'basis': process.get('environment_basis')}
            for process in facts['processes'] if process.get('status') == 'observed'
        ]
    if current_time is None:
        current_time = _current_time_evidence(collector, None, None, facts['processes'], info)
    # Detect replaced control records as well as process reuse during collection.
    for source in list(facts['sources']):
        try:
            if _sha(_read(source['path'])) != source['sha256']:
                issues.append('original_fact_changed_during_observation:' + source['path'])
        except (OSError, ValueError):
            issues.append('original_fact_disappeared_during_observation:' + source['path'])
    for process in facts['processes']:
        if not _stable(process['identity'], collector.identity(process['identity']['pid'])):
            issues.append('process_identity_changed_after_source_observation:' + str(process['identity']['pid']))
    if not _stable(worker, collector.identity(worker.get('pid', 0))):
        issues.append('original_worker_changed_after_source_observation')
    facts['common_issues'] = list(dict.fromkeys(issues))
    auto_issues = list(dict.fromkeys(auto_issues))
    facts['issues'] = list(dict.fromkeys(issues + auto_issues))
    if not facts['issues']:
        facts['status'] = 'verified'
        facts['backend_contract'] = 'sglang_legacy_v1_source_snapshot'
        facts['backend']['adapter'] = 'sglang_legacy_v1'
    auto_contract = {
        'status': facts['status'], 'contract_id': facts['backend_contract'],
        'adapter': facts['backend']['adapter'], 'profile_v2': facts['backend']['profile_v2'],
        'source_refs': [{**source, 'source_root': candidate.get('search_root'),
                         'package_root': posixpath.join(candidate.get('search_root') or '', 'sglang'),
                         'relative_path': posixpath.relpath(source['path'], posixpath.join(candidate.get('search_root') or '', 'sglang'))}
                        for candidate in candidates for source in
                        [candidate.get('module'), candidate.get('environment_source')]
                        if isinstance(source, dict)],
        'issues': list(facts['issues']),
    }
    # A legacy-auto admission already covered its immediate legacy Time path.
    # Its references remain the actual legacy sources, never the current bundle.
    if facts['status'] == 'verified':
        time_contract = {**auto_contract,
                         'ack_meaning': 'transport only; native full-scope evidence required'}
        time_issues = []
    else:
        time_issues = list(current_time['issues'])
        time_contract = {**current_time,
                         'issues': list(dict.fromkeys(issues + time_issues))}
        if not time_contract['issues']:
            time_contract['status'] = 'verified'
    facts['capability_issues'] = {'auto_steps': auto_issues, 'time': time_issues}
    facts['verified_contracts'] = {'auto_steps': auto_contract, 'time': time_contract}
    facts['limitations'] = [
        'Read-only facts do not grant profiling exclusivity or authority to signal processes.',
        'Verification binds current source snapshot and exec environment to native launch and saved readiness; loaded Python module memory and runtime os.environ mutations are not inspected.',
        'Source resolution uses observed cwd/PYTHONPATH/executable installation and version evidence; arbitrary import hooks are not proven absent.',
        'Exact editable handling checks direct bootstrap imports in observed startup roots, not arbitrary transitive imports or live import state.',
    ]
    target = store.root / 'inspections' / (str(time.time_ns()) + '-profiling.json')
    atomic_json(target, facts)
    return {**facts, 'evidence_ref': {'path': str(target), 'sha256': _sha(_read(target))},
            'fact_path': str(target), 'fact_digest': digest(facts)}
