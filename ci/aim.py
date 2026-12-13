"""Prints B's position and rotation from a server log, as five shell words.

A player client keeps its own rotation, so a server-side yaw change does not stick: the harness reads the
rotation the client actually reports instead of assuming the one it asked for.

Usage: python3 ci/aim.py <server.log> <player name>
Output: x y z yaw pitch   (nothing when the log has no data-get line for that player)
"""
import re
import sys


def main():
    path, name = sys.argv[1], sys.argv[2]
    rot = pos = None
    for line in open(path, errors="ignore"):
        if "%s has the following entity data" % name not in line:
            continue
        m = re.search(r"\[(.*)\]", line)
        if not m:
            continue
        vals = [v.strip().rstrip("fd") for v in m.group(1).split(",")]
        if len(vals) == 2:
            rot = vals
        elif len(vals) == 3:
            pos = vals
    if not pos or not rot:
        return
    print(pos[0], pos[1], pos[2], rot[0], rot[1])


if __name__ == "__main__":
    main()
