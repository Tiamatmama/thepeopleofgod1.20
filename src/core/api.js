const https = require('https');
const http = require('http');
const globalConfig = require('./globalConfig');
const { buildThinkingPayload } = require('./thinkingMap');

// 让 data/globalConfig.json（网页「全局服务配置」里保存的默认API密钥）对所有调用方生效
if (!global.API_CONFIG) {
    globalConfig.applyToRuntime();
}

// Qwen 走 DashScope 的 OpenAI 兼容端点。makeRequest 用的是 url.pathname 作为完整请求路径，
// 所以这里必须是带 /chat/completions 的完整端点；只给了 base 时自动补上，免得改配置就 404。
function normalizeQwenEndpoint(url) {
    const fallback = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
    const value = String(url || '').trim();
    if (!value) return fallback;
    if (/\/chat\/completions\/?$/.test(value)) return value;
    return `${value.replace(/\/+$/, '')}/chat/completions`;
}

class APIManager {
    constructor() {
        this.config = global.API_CONFIG || {
            doubao: {
                apiUrl: process.env.DOUBAO_API_URL || 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
                bearerToken: process.env.DOUBAO_BEARER_TOKEN || '',
                modelId: process.env.DOUBAO_MODEL_ID || 'doubao-1.5-lite-32k-250115',
                name: '豆包'
            },
            deepseek: {
                apiUrl: process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/v1/chat/completions',
                bearerToken: process.env.DEEPSEEK_BEARER_TOKEN || '',
                modelId: process.env.DEEPSEEK_MODEL_ID || 'deepseek-flash',
                name: 'DeepSeek'
            }
        };

        // Qwen3.8-Max 通道：globalConfig 只维护 doubao/deepseek，
        // 这里补一个默认通道（同样是 OpenAI 兼容格式），供编码闭环按 apiChannel='qwen' 强制使用。
        // global.API_CONFIG 是共享对象引用，补进去后所有 APIManager 实例都能看到。
        if (!this.config.qwen || typeof this.config.qwen !== 'object') {
            this.config.qwen = {
                apiUrl: normalizeQwenEndpoint(process.env.QWEN_API_URL),
                bearerToken: process.env.QWEN_API_KEY || '',
                modelId: process.env.QWEN_MODEL_ID || 'qwen3.8-max',
                name: 'Qwen'
            };
        }

        const initialAPI = this.config.currentAPI || process.env.CURRENT_API || 'doubao';
        this.currentAPI = this.config[initialAPI] ? initialAPI : 'doubao';
    }

    getCurrentConfig() {
        return this.config[this.currentAPI];
    }

    getCurrentAPI() {
        return this.currentAPI;
    }

    getCurrentAPIName() {
        return this.config[this.currentAPI].name;
    }

    switchAPI(apiName) {
        if (this.config[apiName]) {
            this.currentAPI = apiName;
            return true;
        }
        return false;
    }

    getAllConfigs() {
        return {
            doubao: {
                name: this.config.doubao.name,
                modelId: this.config.doubao.modelId,
                isActive: this.currentAPI === 'doubao'
            },
            deepseek: {
                name: this.config.deepseek.name,
                modelId: this.config.deepseek.modelId,
                isActive: this.currentAPI === 'deepseek'
            },
            qwen: {
                name: this.config.qwen.name,
                modelId: this.config.qwen.modelId,
                isActive: this.currentAPI === 'qwen'
            }
        };
    }
}

class UnifiedAPI {
    constructor() {
        this.apiManager = new APIManager();
        this.maxRetries = 2;
        this.timeout = 45000;
    }

    // 单次回复最大生成 token：MAX_TOKENS 填多大都行，这里按各通道服务端硬上限夹紧
    // 上限来自实测：豆包返回 expected a value <= 12288；DeepSeek 返回 valid range [1, 393216]；
    // Qwen3.8-Max 官方 Max Output 131072（128K，思考模式下同为 131072）
    // 超上限的值服务端会直接 400 拒掉，所以一律夹到该通道上限内
    resolveMaxTokens(currentAPI) {
        const caps = { doubao: 12288, deepseek: 393216, qwen: 131072 };
        const cap = caps[currentAPI] || 4096;
        const wanted = parseInt(process.env.MAX_TOKENS, 10);
        return Number.isFinite(wanted) && wanted > 0 ? Math.min(wanted, cap) : cap;
    }

    async callAPI(messages, customConfig = null, options = {}) {
        // 允许按 options.apiChannel 指定通道（如编码闭环强制走 qwen），
        // 未指定或通道不存在时回落到当前通道，主会话因此不受影响
        const requested = options.apiChannel;
        const currentAPI = (requested && this.apiManager.config[requested])
            ? requested
            : this.apiManager.getCurrentAPI();
        const config = customConfig || this.apiManager.config[currentAPI];

        console.log(`[API调用] 当前API: ${currentAPI}, 模型: ${config.modelId}`);
        console.log(`[API调用] 消息数量: ${messages.length}`);
        if (messages.length > 0) {
            console.log(`[API调用] 第一条消息角色: ${messages[0].role}, 长度: ${messages[0].content?.length || 0}字符`);
        }

        const payload = {
            model: config.modelId,
            messages: messages,
            max_tokens: this.resolveMaxTokens(currentAPI),
            // 事实性发言（如自主发言走 RAG）可传低温压缩自由发挥，默认仍是 0.7
            temperature: Number.isFinite(options.temperature) ? options.temperature : 0.7,
            stream: false
        };

        // function calling：把系统框架能力清单透传给模型，允许模型主动发起工具调用
        const tools = Array.isArray(options.tools) ? options.tools : null;
        if (tools && tools.length > 0) {
            payload.tools = tools;
            payload.tool_choice = options.toolChoice || 'auto';
            console.log(`[API调用] 已注入 ${tools.length} 个系统工具（function calling）`);
        }

        // 思考模式字段：按通道映射（deepseek 用 thinking、qwen 用 preserve_thinking、豆包不认），
        // 映射规则集中在 thinkingMap，三通道复用同一处逻辑
        const thinkingPayload = buildThinkingPayload(currentAPI, options);
        if (thinkingPayload) {
            Object.assign(payload, thinkingPayload);
            console.log(`[API调用] 思考模式: ${JSON.stringify(thinkingPayload)}`);
        }

        const postData = JSON.stringify(payload);

        console.log(`[API调用] 请求体大小: ${Buffer.byteLength(postData)}字节`);

        for (let retry = 0; retry <= this.maxRetries; retry++) {
            try {
                const result = await this.makeRequest(config, postData, currentAPI);
                console.log(`[API成功] ${currentAPI} 调用成功（第${retry + 1}次尝试）`);
                return result;
            } catch (error) {
                console.error(`[API错误] ${currentAPI} 第${retry + 1}次尝试失败: ${error.message}`);
                if (retry < this.maxRetries) {
                    const delay = Math.pow(2, retry) * 1000;
                    console.log(`[API重试] 等待${delay}ms后重试...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                } else {
                    console.error(`[API失败] ${currentAPI} 已达到最大重试次数(${this.maxRetries + 1}次)`);
                    throw error;
                }
            }
        }
    }

    makeRequest(config, postData, currentAPI) {
        return new Promise((resolve, reject) => {
            const url = new URL(config.apiUrl);
            const isHttps = url.protocol === 'https:';
            const protocol = isHttps ? https : http;

            const timeout = setTimeout(() => {
                req.destroy(new Error('API调用超时'));
                console.error(`[API错误] ${currentAPI} 调用超时`);
                reject(new Error('API调用超时'));
            }, this.timeout);

            const options = {
                hostname: url.hostname,
                port: isHttps ? 443 : 80,
                path: url.pathname + url.search,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(postData),
                    'Authorization': `Bearer ${config.bearerToken}`
                },
                timeout: this.timeout,
                rejectUnauthorized: false,
                keepAlive: true,
                keepAliveMsecs: 30000
            };

            console.log(`[API调用] 请求选项: ${JSON.stringify({
                hostname: options.hostname,
                port: options.port,
                path: options.path,
                method: options.method
            })}`);

            const req = protocol.request(options, (res) => {
                clearTimeout(timeout);
                console.log(`[API响应] 状态码: ${res.statusCode}`);
                
                try {
                    const headersObj = typeof res.headers === 'object' && res.headers !== null 
                        ? Object.keys(res.headers).reduce((acc, key) => {
                            acc[key] = res.headers[key];
                            return acc;
                        }, {})
                        : {};
                    console.log(`[API响应] 响应头: ${JSON.stringify(headersObj)}`);
                } catch (e) {
                    console.log(`[API响应] 响应头无法解析: ${e.message}`);
                }

                let data = '';
                res.on('data', chunk => {
                    data += chunk;
                    console.log(`[API响应] 接收数据: ${chunk.length}字节`);
                });

                res.on('end', () => {
                    console.log(`[API响应] 数据接收完成，总长度: ${data.length}字符`);
                    try {
                        const result = JSON.parse(data);
                        if (result.error) {
                            console.error(`[API错误] ${currentAPI} API错误: ${result.error.message}`);
                            reject(new Error(`${currentAPI} API错误: ${result.error.message}`));
                        } else if (!result.choices || result.choices.length === 0) {
                            console.error(`[API错误] ${currentAPI} 没有返回有效响应`);
                            reject(new Error(`${currentAPI} 没有返回有效响应`));
                        } else {
                            console.log(`[API成功] ${currentAPI} 调用成功`);
                            resolve(result);
                        }
                    } catch (e) {
                        console.error(`[API错误] 解析响应失败: ${e.message}`);
                        console.error(`[API错误] 原始响应: ${data.substring(0, 500)}...`);
                        reject(new Error(`解析响应失败: ${e.message}`));
                    }
                });
            });

            req.on('error', (e) => {
                clearTimeout(timeout);
                console.error(`[API错误] ${currentAPI} 请求错误: ${e.message}`);
                reject(e);
            });

            req.on('timeout', () => {
                console.error(`[API错误] ${currentAPI} 请求超时`);
                req.destroy();
                reject(new Error('API调用超时'));
            });

            req.write(postData);
            req.end();
        });
    }

    getAPIManager() {
        return this.apiManager;
    }

    switchAPI(apiName) {
        return this.apiManager.switchAPI(apiName);
    }

    getCurrentAPI() {
        return this.apiManager.getCurrentAPI();
    }

    getCurrentAPIName() {
        return this.apiManager.getCurrentAPIName();
    }
}

module.exports = { UnifiedAPI, APIManager };
