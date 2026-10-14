const crypto = require('crypto');

class SecurityModule {
  constructor() {
    this.algorithm = 'aes-256-cbc';
    this.secretKey = process.env.ENCRYPTION_KEY || 'default-encryption-key-change-in-production';
    this.ivLength = 16;
    
    // 确保密钥长度正确
    if (this.secretKey.length < 32) {
      this.secretKey = crypto.createHash('sha256').update(this.secretKey).digest('hex').substring(0, 32);
    } else {
      this.secretKey = this.secretKey.substring(0, 32);
    }
  }

  // 加密数据
  encrypt(text) {
    try {
      const iv = crypto.randomBytes(this.ivLength);
      const cipher = crypto.createCipheriv(this.algorithm, this.secretKey, iv);
      let encrypted = cipher.update(text, 'utf8', 'hex');
      encrypted += cipher.final('hex');
      return { iv: iv.toString('hex'), encryptedData: encrypted };
    } catch (error) {
      console.error('加密失败:', error);
      return null;
    }
  }

  // 解密数据
  decrypt(encryptedData, iv) {
    try {
      const decipher = crypto.createDecipheriv(this.algorithm, this.secretKey, Buffer.from(iv, 'hex'));
      let decrypted = decipher.update(encryptedData, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch (error) {
      console.error('解密失败:', error);
      return null;
    }
  }

  // 生成随机ID
  generateId() {
    return crypto.randomUUID();
  }

  // 验证API密钥格式
  validateApiKey(apiKey) {
    if (!apiKey || typeof apiKey !== 'string') {
      return false;
    }
    // 简单验证格式
    return apiKey.length > 10;
  }

  // 脱敏处理 - 隐藏敏感信息
  maskSensitiveData(data, fields = ['bearerToken', 'apiKey', 'password', 'secret']) {
    if (typeof data === 'object') {
      const result = { ...data };
      for (const field of fields) {
        if (result[field]) {
          const value = result[field];
          if (value.length <= 4) {
            result[field] = '****';
          } else {
            result[field] = value.substring(0, 4) + '****' + value.substring(value.length - 4);
          }
        }
      }
      return result;
    }
    return data;
  }

  // 日志脱敏 - 确保日志中不包含敏感信息
  sanitizeLog(message) {
    if (typeof message === 'string') {
      // 移除Bearer Token
      return message.replace(/Bearer\s+[a-zA-Z0-9\-]+/g, 'Bearer ***');
    }
    return message;
  }

  // 安全的JSON字符串化（防止敏感信息泄露）
  safeStringify(obj) {
    const visited = new WeakSet();
    return JSON.stringify(obj, (key, value) => {
      // 检查敏感字段
      const sensitiveKeys = ['bearerToken', 'apiKey', 'password', 'secret', 'token'];
      if (sensitiveKeys.includes(key.toLowerCase())) {
        if (typeof value === 'string' && value.length > 4) {
          return value.substring(0, 4) + '****' + value.substring(value.length - 4);
        }
        return '****';
      }
      
      // 防止循环引用
      if (typeof value === 'object' && value !== null) {
        if (visited.has(value)) {
          return '[Circular]';
        }
        visited.add(value);
      }
      
      return value;
    }, 2);
  }

  // 检查是否包含敏感信息
  containsSensitiveInfo(text) {
    const sensitivePatterns = [
      /Bearer\s+[a-zA-Z0-9\-_]+/gi,
      /api[_-]?key\s*[=:]\s*["']?[a-zA-Z0-9\-_]+["']?/gi,
      /password\s*[=:]\s*["']?[a-zA-Z0-9\-_]+["']?/gi,
      /secret\s*[=:]\s*["']?[a-zA-Z0-9\-_]+["']?/gi
    ];
    
    return sensitivePatterns.some(pattern => pattern.test(text));
  }
}

module.exports = SecurityModule;