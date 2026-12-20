"""Bounded, version-checked reads for ordinary local filesystem writers.

The returned slice is captured in the same stream as its whole-file digest.
A second observation and inode/size/mtime/ctime/path checks reject concurrent
replace/append/in-place writes. This is an observed snapshot, not a writer lock
or a transaction against privileged metadata forgery/cache-invisible writers.
"""
from __future__ import annotations
import hashlib
import os
import stat
import sys
from pathlib import Path
from .core import CoreError

MAX_READ = 1048576
CHUNK = 1048576


def _version(value):
    return {'device':value.st_dev,'inode':value.st_ino,'size':value.st_size,
            'mtime_ns':value.st_mtime_ns,'ctime_ns':value.st_ctime_ns}


def _changing(path, fact):
    raise CoreError('evidence_changing',fact+'; no stable original/digest returned','read',[str(path)])


def _check_version(path, stream, expected):
    try:
        current=os.fstat(stream.fileno());named=path.lstat()
    except (FileNotFoundError,NotADirectoryError):
        _changing(path,'Original pathname disappeared during read')
    if (not stat.S_ISREG(current.st_mode) or not stat.S_ISREG(named.st_mode)
            or _version(current)!=expected or _version(named)!=expected):
        _changing(path,'Original identity, path, length or modification/change version changed')


def _scan(stream, size, offset, limit, full_digest, checkpoint=None):
    """Fixed initial-size bound; never follow an indefinitely growing writer."""
    if not full_digest:
        wanted=min(limit,max(0,size-offset));stream.seek(min(offset,size))
        if checkpoint is not None:checkpoint()
        data=stream.read(wanted)
        if checkpoint is not None:checkpoint()
        if len(data)!=wanted:raise EOFError('Original shrank during slice read')
        return None,data
    stream.seek(0);remaining=size;position=0;pieces=[];whole=hashlib.sha256()
    while remaining:
        if checkpoint is not None:checkpoint()
        block=stream.read(min(CHUNK,remaining))
        if checkpoint is not None:checkpoint()
        if not block:raise EOFError('Original shrank during digest observation')
        whole.update(block)
        begin=max(0,offset-position);end=min(len(block),offset+limit-position)
        if begin<end:pieces.append(block[begin:end])
        position+=len(block);remaining-=len(block)
    return 'sha256:'+whole.hexdigest(),b''.join(pieces)


def read_file_snapshot(path, offset=0, limit=16000, expected_sha256=None, full_digest=True, expected_read_version=None, checkpoint=None):
    """Return raw bytes and hashes from two equal, version-checked observations.

    Memory is bounded by the returned slice plus an IO chunk. Whole-file
    hashing reads exactly the initially observed size twice; it never retries
    until a writer is quiet. full_digest=False returns no whole-file hash and
    checks the requested slice twice; an expected hash always forces full mode.
    Ordinary visible mutations cause evidence_changing (including same-size
    rewrites with restored mtime, via ctime/content checks). A stable result
    describes the last checked version, not future service state.
    An optional checkpoint bounds cooperative work before open, around each
    <=1MiB read in both observations, and after descriptor close. It cannot
    interrupt an in-flight blocking filesystem call or observe remote user
    cancellation; callers must retain their original global deadline checks.
    """
    if type(offset)!=int or not 0<=offset<=sys.maxsize or type(limit)!=int or not 1<=limit<=MAX_READ:
        raise CoreError('input','offset >=0 and 1<=limit<=1048576 bytes required','read')
    if expected_sha256 is not None and (not isinstance(expected_sha256,str)
            or len(expected_sha256)!=71 or not expected_sha256.startswith('sha256:')
            or any(c not in '0123456789abcdefABCDEF' for c in expected_sha256[7:])):
        raise CoreError('input','Expected a complete sha256:<64 hex> digest','read')
    path=Path(path);descriptor=None
    try:
        if checkpoint is not None:checkpoint()
        before=path.lstat()
        if not stat.S_ISREG(before.st_mode):
            raise CoreError('evidence','Original must be a regular, nonsymlink file','read',[str(path)])
        version=_version(before)
        if expected_read_version is not None:
            if (not isinstance(expected_read_version,dict) or set(expected_read_version)!=set(version)
                    or any(type(v) is not int for v in expected_read_version.values())):
                raise CoreError('input','Expected complete original read_version fields','read')
            if version!=expected_read_version:
                _changing(path,'Original version differs from the selected read version')
        if checkpoint is not None:checkpoint()
        descriptor=os.open(path,os.O_RDONLY|getattr(os,'O_CLOEXEC',0)|getattr(os,'O_NOFOLLOW',0))
        if checkpoint is not None:checkpoint()
        with os.fdopen(descriptor,'rb',buffering=0) as stream:
            descriptor=None
            _check_version(path,stream,version)
            if checkpoint is not None:checkpoint()
            compute=bool(full_digest or expected_sha256 is not None)
            first_sha,raw=_scan(stream,version['size'],offset,limit,compute,checkpoint=checkpoint)
            _check_version(path,stream,version)
            if checkpoint is not None:checkpoint()
            second_sha,repeated=_scan(stream,version['size'],offset,limit,compute,checkpoint=checkpoint)
            _check_version(path,stream,version)
            if checkpoint is not None:checkpoint()
            if first_sha!=second_sha or raw!=repeated:
                _changing(path,'Two bounded observations disagree despite metadata checks')
            if expected_sha256 is not None and first_sha.lower()!=expected_sha256.lower():
                raise CoreError('evidence','Original digest differs from supplied snapshot','read',[str(path)])
            snapshot={'raw':raw,'sha256':first_sha,
                    'slice_sha256':'sha256:'+hashlib.sha256(raw).hexdigest(),
                    'total_bytes':version['size'],'bytes_read':len(raw),'offset':offset,
                    'partial':offset!=0 or len(raw)<version['size'],'changing':False,
                    'read_version':version,
                    'version_selection':'explicit prior observed version' if expected_read_version is not None else 'current observed version',
                    'verification':'same descriptor; slice captured with digest; two matching observations; path/inode/size/mtime/ctime checked',
                    'hash_meaning':'Complete file for the checked observed version' if compute else 'Whole-file digest not computed; slice digest only',
                    'read_limits':'No writer lock or protection against privileged metadata forgery or filesystem mutations invisible to this reader'}
        if checkpoint is not None:checkpoint()
        return snapshot
    except EOFError as exc:
        _changing(path,str(exc))
    except CoreError:
        raise
    except OSError as exc:
        raise CoreError('evidence','Original could not be opened/read safely: '+type(exc).__name__,'read',[str(path)]) from exc
    finally:
        if descriptor is not None:os.close(descriptor)
