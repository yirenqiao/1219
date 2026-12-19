"""命令行入口：python -m logsentinel {analyze,demo,watch,rules} ..."""
from __future__ import annotations

import sys

from .cli import main

if __name__ == "__main__":
    sys.exit(main())
