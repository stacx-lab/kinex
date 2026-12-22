"""For the TypeScript runtime: resolve the tree below a base link from URDF XML on stdin, printed as JSON."""
import json
import sys

from kinex.common.urdf import read_tree

if __name__ == "__main__":
    print(json.dumps(read_tree(None, sys.argv[1], sys.stdin.read()), allow_nan=False))
