"""codex 版 resume id 判定 —— 与 is_real_claude_resume_id 平行，非 if 分支。"""

from __future__ import annotations

import unittest

from awb_common.resume_id import (
    is_real_claude_resume_id,
    is_real_codex_resume_id,
    normalize_claude_resume_id,
    normalize_codex_resume_id,
)


class CodexResumeIdTests(unittest.TestCase):
    def test_rejects_placeholders_and_sentinels(self) -> None:
        for bad in ("resume_abc123", "", None, "  ", "awb:sess_deadbeef", "<pending>", "usage:desktop-id", "new"):
            self.assertFalse(is_real_codex_resume_id(bad), msg=repr(bad))
            self.assertIsNone(normalize_codex_resume_id(bad), msg=repr(bad))

    def test_accepts_real_thread_id(self) -> None:
        # codex threadId (== sdkSessionId, JSON-RPC thread/resume 入参) 同样是 uuid 形态。
        thread_id = "01234567-89ab-cdef-0123-456789abcdef"
        self.assertTrue(is_real_codex_resume_id(thread_id))
        self.assertEqual(normalize_codex_resume_id(f"  {thread_id}  "), thread_id)

    def test_is_a_distinct_function_from_the_claude_one(self) -> None:
        # 平行长出一份，不是共享同一个符号 —— 未来两条口径分叉时互不牵连。
        self.assertIsNot(is_real_codex_resume_id, is_real_claude_resume_id)
        self.assertIsNot(normalize_codex_resume_id, normalize_claude_resume_id)


if __name__ == "__main__":
    unittest.main()
