"""Recognize filesystem errors wrapped by document parsers."""

import errno
from typing import Optional


def caused_by_os_error(exc: BaseException, errnos: Optional[set[int]] = None) -> bool:
    seen = set()
    current: Optional[BaseException] = exc
    while current is not None and id(current) not in seen:
        if isinstance(current, OSError) and (errnos is None or current.errno in errnos):
            return True
        seen.add(id(current))
        current = current.__cause__ or current.__context__
    return False


def is_source_read_denial(exc: BaseException) -> bool:
    return caused_by_os_error(exc, {errno.EACCES, errno.EPERM})
