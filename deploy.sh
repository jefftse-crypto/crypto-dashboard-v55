#!/bin/bash

set -e

# 1. 安裝基礎環境：Node.js, pnpm, pm2
echo "🚀 正在安裝基礎環境：Node.js, pnpm, pm2..."
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get update
sudo apt-get install -y nodejs
sudo npm install -g pnpm pm2

# 2. 解壓專案源碼
echo "📦 正在解壓 Crypto Dashboard 專案源碼..."
mkdir -p ~/crypto-dashboard
tar -xzf dashboard_source.tar.gz -C ~/crypto-dashboard/

# 3. 複製配置檔案
echo "⚙️ 正在複製配置檔案..."
cp ecosystem.config.cjs ~/crypto-dashboard/

# 4. 安裝專案依賴
echo "🛠️ 正在安裝專案依賴 (pnpm install)..."
cd ~/crypto-dashboard
pnpm install

# 5. 編譯與建置專案
echo "🏗️ 正在編譯與建置專案 (pnpm build)..."
pnpm build

# 6. 啟動服務並儲存 PM2 狀態
echo "🚀 正在啟動服務 (pm2 start)..."
pm2 start ecosystem.config.cjs
pm2 save

echo "✅ Crypto Dashboard 部署完成！請訪問 http://localhost:3000 或您的伺服器 IP:3000"
echo "您可以通過 'pm2 logs crypto-dashboard' 查看日誌"
