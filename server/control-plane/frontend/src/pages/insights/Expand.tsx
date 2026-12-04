import { useState } from "react";

/** 长文本默认一行省略，点一下展开 / 收起；短文本原样显示。 */
export function Expand({ text, limit = 36, className = "c" }: { text: string; limit?: number; className?: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > limit;
  return (
    <span
      className={`${className} ins-exp${open ? " open" : ""}${long ? " long" : ""}`}
      title={long && !open ? "点击展开" : undefined}
      onClick={long ? () => setOpen((o) => !o) : undefined}
    >
      {text}
    </span>
  );
}
