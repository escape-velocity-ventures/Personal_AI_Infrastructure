"""Find the cloning reference (recording + transcript) for a voice.

Private recordings live outside this repository, which has a public mirror.
They are looked up first; the repository's own refs/ directory is second.
"""
import os

REPO_REFS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "refs")
PRIVATE_REFS_DIR = os.path.expanduser(
    os.environ.get("QWEN3_PRIVATE_REFS_DIR") or "~/.local/share/pai-voice-system/refs"
)


def ref_for(voice, dirs=None):
    """Return (wav_path, ref_text) if a reference exists for this voice, else None."""
    name = (voice or "").lower()
    for d in dirs or (PRIVATE_REFS_DIR, REPO_REFS_DIR):
        wav = os.path.join(d, f"{name}.wav")
        txt = os.path.join(d, f"{name}.txt")
        if os.path.exists(wav) and os.path.exists(txt):
            with open(txt) as fh:
                return wav, fh.read().strip()
    return None
