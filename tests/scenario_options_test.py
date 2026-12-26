#!/usr/bin/env python3
"""Checks for scripts/scenario_options.py.

The scenario file name is read from a nested, length-prefixed blob. If the
format is misread, every game silently loses its scenario name and Hobbit 3v3
games are dropped as unfinished 4v4s, so the decoding is pinned down here.

Run with:  python3 tests/scenario_options_test.py
"""

import base64
import json
import os
import sys
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from scripts.scenario_options import (  # noqa: E402
    decode_options,
    is_hobbit_3v3,
    scenario_name,
    seated_3v3,
)


def encode_options(entries):
    """Builds a blob the way the game API does."""
    blob = bytes([len(entries)])
    for key, value in entries:
        text = f"{key}:{value}".encode("utf-8")
        blob += len(text).to_bytes(4, "little") + text
    quoted = json.dumps(base64.b64encode(blob).decode("ascii"))
    return base64.b64encode(zlib.compress(quoted.encode("latin-1"))).decode("ascii")


def main():
    options = encode_options([
        ("61", "-1"),
        ("52", "EfzpAIa7VkOwujnOSaWt9Q=="),
        ("38", "The_Hobbit_V1,2c Legacy.aoe2scenario"),
        ("10", "10875"),
    ])

    decoded = decode_options(options)
    assert decoded["38"] == "The_Hobbit_V1,2c Legacy.aoe2scenario", decoded
    assert decoded["52"] == "EfzpAIa7VkOwujnOSaWt9Q==", "values may contain ':' or '='"
    assert decoded["10"] == "10875"

    assert scenario_name({"options": options}) == "The_Hobbit_V1,2c Legacy.aoe2scenario"

    # Random maps and broken blobs must give an empty name, never an exception:
    # the scraper calls this on every game it sees.
    assert scenario_name({"options": encode_options([("10", "1")])}) == ""
    assert scenario_name({}) == ""
    assert scenario_name({"options": None}) == ""
    assert scenario_name({"options": "not base64!"}) == ""
    assert scenario_name({"options": base64.b64encode(b"plain").decode()}) == ""

    # Only the file name marks a Hobbit 3v3. The lobby has the usual eight slots
    # and can be called anything.
    for name in (
        "The_Hobbit_V3vs3 V1,0 Legacy.aoe2scenario",
        "The_Hobbit_V3vs3 V1,0e  Legacy.aoe2scenario",
        "The_Hobbit_V3vs3 V1,1a  Legacy.aoe2scenario",
    ):
        assert is_hobbit_3v3(name), name
    for name in (
        "The_Hobbit_V1,2c Legacy.aoe2scenario",
        "The_Hobbit_V1,93n_War_Of_the_Orcs_and_Dwarves_DE_.aoe2scenario",
        "Another Map 3v3.aoe2scenario",
        "",
    ):
        assert not is_hobbit_3v3(name), name

    # Only the six seats that play are kept. An empty slot (profile "-1") is not
    # a player, and someone watching from p4 or p8 must not get a win or a loss.
    six = [
        {"profile_id": str(number), "civ_position": seat}
        for number, seat in enumerate(("p1", "p2", "p3", "p5", "p6", "p7"), start=1)
    ]
    watcher = {"profile_id": "7", "civ_position": "p4"}
    empty_p8 = {"profile_id": "-1", "civ_position": "p8"}
    empty_p7 = {"profile_id": "-1", "civ_position": "p7"}
    assert seated_3v3(six + [watcher, empty_p8]) == six
    assert seated_3v3(six[:5] + [watcher, empty_p7]) == six[:5]

    print("scenario options: all checks passed")


if __name__ == "__main__":
    main()
