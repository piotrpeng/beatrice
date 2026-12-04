import json
from dataclasses import dataclass
from datetime import datetime

import pytest
from awb_common import json_codec
from awb_common.json_response import JSONResponse


@pytest.mark.parametrize("value", [
    {"text": '中文\n"', "empty": None}, [1 << 100, -(1 << 80)], {5: "five"},
    {"v": "\udcff"}, {"v": float("inf")}, (True, None, 2), {"a": [float("-inf")]},
])
def test_json_value_round_trip(value):
    expected = json.loads(json.dumps(value))
    assert json_codec.loads(json_codec.dump_text(value)) == expected
    assert json_codec.loads(json_codec.dump_bytes(value)) == expected


def test_decode_historical_text_and_error_types():
    assert json_codec.loads('{"v": 18446744073709551616}')["v"] == 18446744073709551616
    assert type(json_codec.loads("18446744073709551616")) is int
    assert json_codec.loads('"资料"'.encode("utf-16")) == "资料"
    with pytest.raises(json.JSONDecodeError):
        json_codec.loads("broken")
    with pytest.raises(TypeError):
        json_codec.loads(None)


def test_response_rejects_nonfinite_and_accepts_null():
    assert JSONResponse({"a": None}).body == b'{"a":null}'
    with pytest.raises(ValueError):
        JSONResponse({"a": [None, float("nan")]})


def test_non_json_objects_still_fail():
    @dataclass
    class Record:
        name: str

    for value in (datetime(2026, 1, 1), Record("example")):
        with pytest.raises(TypeError):
            json_codec.dump_text(value)


def test_mysql_json_column_preserves_old_text_and_large_ids():
    from sqlalchemy import JSON
    from awb_common.db import MysqlConfig, make_engine

    engine = make_engine(MysqlConfig())
    try:
        column = JSON()
        encode = column.bind_processor(engine.dialect)
        decode = column.result_processor(engine.dialect, None)
        old_text = '{"id": 18446744073709551617, "name": "\\u4e2d", "value": null}'
        value = decode(old_text)
        assert value == {"id": 18446744073709551617, "name": "中", "value": None}
        assert type(value["id"]) is int
        assert decode(encode(value)) == value
    finally:
        engine.dispose()
