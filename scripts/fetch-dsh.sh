#!/usr/bin/env bash
set -euo pipefail

TARGET_DIR="reference/deepseek-harness"

if [ -d "$TARGET_DIR/.git" ]; then
  echo "✅ $TARGET_DIR 已存在，正在拉取最新浅克隆更新..."
  git -C "$TARGET_DIR" pull --ff-only || true
else
  echo "📦 正在拉取 deepseek-ai/deepseek-harness 官方源码到 $TARGET_DIR ..."
  mkdir -p reference
  git clone --depth 1 https://github.com/deepseek-ai/deepseek-harness.git "$TARGET_DIR"
fi

echo "🎉 完成！现在可以对照 $TARGET_DIR 源码阅读各阶段教程。"
