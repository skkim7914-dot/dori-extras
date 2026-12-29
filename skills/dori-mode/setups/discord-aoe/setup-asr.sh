#!/usr/bin/env bash
# Installs local speech-to-text for transcribe.sh: a static ffmpeg, whisper.cpp (CUDA when nvcc is present,
# otherwise CPU) and a ggml model. Re-running skips what is already there.
# Native Windows (run it with Git Bash): the pinned release builds instead of a compile, the CUDA one when nvidia-smi
# works, each checked against its sha256.
set -euo pipefail
D="${DORI_ASR_DIR:-$HOME/.dori/asr}"
MODEL="${DORI_ASR_MODEL:-ggml-large-v3.bin}"
mkdir -p "$D/bin" "$D/models"
export PATH="/usr/local/cuda/bin:$PATH"

case "$(uname -s)" in MINGW* | MSYS*) windows=1 ;; *) windows= ;; esac
# release_zip <url> <sha256> <dir> <leading folders to drop> [member pattern]: a checked release zip unpacked into dir.
# Git Bash has no unzip and its tar reads no zip; Windows' own tar.exe does.
release_zip() (
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 5 --retry-all-errors -o "$tmp/release.zip" "$1" || exit 1
  echo "$2  $tmp/release.zip" | sha256sum -c --quiet - || exit 1
  mkdir -p "$3"
  "$(cygpath -u "$SYSTEMROOT")/System32/tar.exe" -xf "$(cygpath -w "$tmp/release.zip")" -C "$(cygpath -w "$3")" --strip-components "$4" "${@:5}"
)

if [ -n "$windows" ] && [ ! -x "$D/bin/ffmpeg" ]; then
  release_zip https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip \
    b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd "$D/bin" 2 '*/bin/ffmpeg.exe'
elif [ ! -x "$D/bin/ffmpeg" ]; then
  case "$(uname -m)" in
    x86_64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) echo "no static ffmpeg build for $(uname -m); put an ffmpeg binary at $D/bin/ffmpeg" >&2; exit 1 ;;
  esac
  tmp=$(mktemp -d)
  curl -fsSL -o "$tmp/ff.tar.xz" "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-$arch-static.tar.xz"
  tar -xJf "$tmp/ff.tar.xz" -C "$tmp"
  cp "$tmp"/ffmpeg-*-static/ffmpeg "$D/bin/ffmpeg"
  rm -rf "$tmp"
fi
"$D/bin/ffmpeg" -version | head -1

if [ -n "$windows" ]; then
  whisper=https://github.com/ggml-org/whisper.cpp/releases/download/b5907
  if nvidia-smi >/dev/null 2>&1; then
    [ -x "$D/whisper.cpp/build-cuda/bin/whisper-cli" ] ||
      release_zip "$whisper/whisper-bin-win-cuda-12.4.0-x64.zip" \
        34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039 "$D/whisper.cpp/build-cuda/bin" 1
  else
    [ -x "$D/whisper.cpp/build/bin/whisper-cli" ] ||
      release_zip "$whisper/whisper-bin-x64.zip" \
        ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b "$D/whisper.cpp/build/bin" 1
  fi
else
  [ -d "$D/whisper.cpp" ] || git clone --depth 1 https://github.com/ggml-org/whisper.cpp "$D/whisper.cpp"
  cd "$D/whisper.cpp"
  if command -v nvcc >/dev/null; then
    [ -x build-cuda/bin/whisper-cli ] || {
      cmake -B build-cuda -DGGML_CUDA=ON -DCMAKE_BUILD_TYPE=Release -DCMAKE_CUDA_ARCHITECTURES=native
      cmake --build build-cuda -j "$(nproc)" --target whisper-cli
    }
  else
    [ -x build/bin/whisper-cli ] || {
      cmake -B build -DCMAKE_BUILD_TYPE=Release
      cmake --build build -j "$(nproc)" --target whisper-cli
    }
  fi
fi

if [ ! -s "$D/models/$MODEL" ]; then
  # -C -: a run that was cut off goes on from the .part file it left
  curl -fL --retry 5 --retry-all-errors -C - -o "$D/models/$MODEL.part" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$MODEL"
  mv "$D/models/$MODEL.part" "$D/models/$MODEL"
fi
echo "ASR-SETUP-DONE"
