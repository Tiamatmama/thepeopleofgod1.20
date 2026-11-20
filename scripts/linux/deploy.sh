#!/bin/bash

# 切换到项目根目录（脚本位于 scripts/linux/ 下）
cd "$(dirname "$0")/../.." || exit 1

echo "=== thepeopleofgod1.20 部署脚本 ==="
echo ""

if [ -z "$1" ]; then
    echo "使用方法: $0 <服务器IP> <用户名> [端口]"
    echo "示例: $0 154.64.255.172 root 41888"
    exit 1
fi

SERVER_IP="$1"
USER="${2:-root}"
PORT="${3:-41888}"

echo "目标服务器: $USER@$SERVER_IP"
echo "端口: $PORT"
echo ""

echo "[1/5] 连接服务器并安装依赖..."
ssh "$USER@$SERVER_IP" << 'EOF'
    echo "更新系统..."
    apt-get update && apt-get upgrade -y
    
    echo "检查 Node.js..."
    if command -v node &> /dev/null; then
        echo "已检测到 Node.js $(node -v)，跳过安装"
    else
        echo "未检测到 Node.js，开始安装 20.x..."
        curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
        apt-get install -y nodejs
    fi
    
    echo "安装 ffmpeg..."
    if ! command -v ffmpeg &> /dev/null; then
        apt-get install -y ffmpeg
    fi
    
    echo "安装 PM2..."
    if ! command -v pm2 &> /dev/null; then
        npm install -g pm2
    fi
    
    node --version
    npm --version
EOF

echo ""
echo "[2/5] 创建项目目录..."
ssh "$USER@$SERVER_IP" << 'EOF'
    mkdir -p /opt/thepeopleofgod
EOF

echo ""
echo "[3/5] 上传项目文件..."
scp -r ./* "$USER@$SERVER_IP:/opt/thepeopleofgod/"

echo ""
echo "[4/5] 安装项目依赖..."
ssh "$USER@$SERVER_IP" << 'EOF'
    cd /opt/thepeopleofgod
    npm install --production
EOF

echo ""
echo "[5/5] 配置防火墙并启动服务..."
ssh "$USER@$SERVER_IP" << EOF
    echo "配置防火墙..."
    ufw allow $PORT/tcp
    ufw allow ssh
    ufw --force enable
    
    echo "创建数据目录..."
    mkdir -p /opt/thepeopleofgod/data/tts_output
    mkdir -p /opt/thepeopleofgod/data/sessions
    mkdir -p /opt/thepeopleofgod/data/user_memories
    
    echo "启动服务..."
    cd /opt/thepeopleofgod
    NODE_ENV=production PORT=$PORT pm2 start src/server/index.js --name "emotion-server"
    
    echo "设置开机自启..."
    pm2 startup systemd
    pm2 save
EOF

echo ""
echo "=== 部署完成 ==="
echo ""
echo "服务地址: http://$SERVER_IP:$PORT"
echo "管理命令:"
echo "  pm2 status          # 查看状态"
echo "  pm2 logs emotion-server  # 查看日志"
echo "  pm2 restart emotion-server  # 重启服务"