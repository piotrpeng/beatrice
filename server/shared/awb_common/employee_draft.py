"""Limits shared by the control plane and execution node for employee drafting."""

# The current form contains JSON-escaped instructions and starters. Control
# characters can take six characters each, before the surrounding prompt.
MAX_DRAFT_PROMPT_CHARS = 320_000
