from typing import Any

from starlette.responses import JSONResponse as StarletteJSONResponse

from awb_common.json_codec import dump_bytes


class JSONResponse(StarletteJSONResponse):
    def render(self, content: Any) -> bytes:
        return dump_bytes(content, allow_nan=False)
