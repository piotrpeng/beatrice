#!/usr/bin/env python3
"""Read-only validation for Kwork bilingual release notices."""

import argparse
import json
import sys
from collections import Counter
from pathlib import Path


CATEGORIES = {"feature": 0, "improvement": 1, "fix": 2}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def nonempty_line(value):
    return isinstance(value, str) and bool(value.strip()) and "\n" not in value and "\r" not in value


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, f"duplicate JSON key: {key}")
        result[key] = value
    return result


def validate(path, archive=None):
    raw = path.read_bytes()
    require(b"\r" not in raw, "use LF line endings")
    notice = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_keys)
    require(isinstance(notice, dict), "notice must be an object")
    require(type(notice.get("schemaVersion")) is int and notice["schemaVersion"] == 1, "schemaVersion must be 1")
    require(set(notice) == {"schemaVersion", "contentByLocale"}, "unexpected or missing notice fields")
    locales = notice["contentByLocale"]
    require(isinstance(locales, dict) and set(locales) == {"zh-CN", "en"}, "provide zh-CN and en")
    reference = None
    summary = {}
    for locale, content in locales.items():
        require(isinstance(content, dict) and set(content) == {"intro", "topics"}, f"{locale}: provide intro and topics only")
        require(nonempty_line(content["intro"]), f"{locale}: intro must be a nonempty line")
        topics = content["topics"]
        require(isinstance(topics, list) and bool(topics), f"{locale}: topics must be a nonempty array")
        ids = set()
        layout = []
        for index, topic in enumerate(topics, 1):
            label = f"{locale} topic {index}"
            require(isinstance(topic, dict), f"{label}: must be an object")
            fields = set(topic)
            require({"id", "category", "title"} <= fields <= {"id", "category", "title", "contributors"}, f"{label}: unexpected or missing fields")
            require(nonempty_line(topic["id"]), f"{label}: id must be a nonempty line")
            require(topic["id"] not in ids, f"{label}: duplicate id {topic['id']}")
            ids.add(topic["id"])
            require(isinstance(topic["category"], str) and topic["category"] in CATEGORIES, f"{label}: invalid category")
            require(nonempty_line(topic["title"]), f"{label}: title must be a nonempty line")
            if "contributors" in topic:
                contributors = topic["contributors"]
                require(isinstance(contributors, list) and all(nonempty_line(x) for x in contributors), f"{label}: invalid contributors")
            layout.append((topic["id"], topic["category"]))
        ranks = [CATEGORIES[category] for _, category in layout]
        require(ranks == sorted(ranks), f"{locale}: order topics by feature, improvement, fix")
        if reference is None:
            reference = layout
        else:
            require(reference == layout, "locale IDs, categories, or order differ")
        summary[locale] = dict(Counter(topic["category"] for topic in topics))
    if archive is not None:
        require(archive.read_bytes() == raw, "archive differs from source notice")
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("notice", type=Path)
    parser.add_argument("--archive", type=Path)
    args = parser.parse_args()
    try:
        summary = validate(args.notice, args.archive)
    except (OSError, UnicodeError, ValueError) as error:
        print(f"NOTICE_INVALID: {error}", file=sys.stderr)
        return 1
    print("NOTICE_OK " + json.dumps(summary, ensure_ascii=True, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
