const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

class OptimizedStorage {
    constructor(storageDir, options = {}) {
        this.storageDir = storageDir;
        this.maxMemoryItems = options.maxMemoryItems || 100;
        this.maxDiskItems = options.maxDiskItems || 10000;
        this.compressData = options.compressData !== false;
        
        this.memoryCache = new Map();
        this.accessCount = new Map();
        this.accessOrder = [];
        
        this.ensureStorageDir();
    }
    
    ensureStorageDir() {
        if (!fs.existsSync(this.storageDir)) {
            fs.mkdirSync(this.storageDir, { recursive: true });
        }
    }
    
    generateKey(id) {
        if (typeof id === 'string') {
            return id.length <= 64 ? id : this.hashString(id);
        }
        return this.hashString(JSON.stringify(id));
    }
    
    hashString(str) {
        let hash = 0;
        for (let i = 0; i < str.length; i++) {
            const char = str.charCodeAt(i);
            hash = ((hash << 5) - hash) + char;
            hash = hash & hash;
        }
        return Math.abs(hash).toString(36) + Date.now().toString(36);
    }
    
    serialize(data) {
        const json = JSON.stringify(data);
        if (this.compressData && json.length > 1024) {
            const compressed = zlib.deflateSync(Buffer.from(json, 'utf8'));
            return {
                data: compressed.toString('base64'),
                compressed: true,
                size: json.length
            };
        }
        return {
            data: json,
            compressed: false,
            size: json.length
        };
    }
    
    deserialize(storage) {
        try {
            const json = storage.compressed 
                ? zlib.inflateSync(Buffer.from(storage.data, 'base64')).toString('utf8')
                : storage.data;
            return JSON.parse(json);
        } catch (error) {
            console.error('[OptimizedStorage] 反序列化失败:', error);
            return null;
        }
    }
    
    set(id, data, metadata = {}) {
        const key = this.generateKey(id);
        const serialized = this.serialize(data);
        
        const item = {
            key,
            id,
            data: serialized,
            metadata,
            timestamp: Date.now(),
            size: serialized.size
        };
        
        this.updateAccessOrder(key);
        this.memoryCache.set(key, item);
        
        if (this.memoryCache.size > this.maxMemoryItems) {
            this.evictToDisk();
        }
        
        this.saveToDisk(key, item);
        
        return key;
    }
    
    get(id) {
        const key = this.generateKey(id);
        
        if (this.memoryCache.has(key)) {
            this.updateAccessOrder(key);
            const item = this.memoryCache.get(key);
            this.accessCount.set(key, (this.accessCount.get(key) || 0) + 1);
            return this.deserialize(item.data);
        }
        
        const diskItem = this.loadFromDisk(key);
        if (diskItem) {
            this.updateAccessOrder(key);
            this.memoryCache.set(key, diskItem);
            this.accessCount.set(key, (this.accessCount.get(key) || 0) + 1);
            
            if (this.memoryCache.size > this.maxMemoryItems) {
                this.evictToDisk();
            }
            
            return this.deserialize(diskItem.data);
        }
        
        return null;
    }
    
    has(id) {
        const key = this.generateKey(id);
        return this.memoryCache.has(key) || this.existsOnDisk(key);
    }
    
    delete(id) {
        const key = this.generateKey(id);
        this.memoryCache.delete(key);
        this.accessOrder = this.accessOrder.filter(k => k !== key);
        this.accessCount.delete(key);
        this.deleteFromDisk(key);
    }
    
    updateAccessOrder(key) {
        this.accessOrder = this.accessOrder.filter(k => k !== key);
        this.accessOrder.push(key);
    }
    
    evictToDisk() {
        if (this.accessOrder.length === 0) return;
        
        const lruKey = this.accessOrder[0];
        const item = this.memoryCache.get(lruKey);
        
        if (item) {
            this.saveToDisk(lruKey, item);
            this.memoryCache.delete(lruKey);
        }
        
        this.accessOrder.shift();
    }
    
    saveToDisk(key, item) {
        try {
            const filePath = path.join(this.storageDir, `${key}.json`);
            fs.writeFileSync(filePath, JSON.stringify(item), 'utf8');
        } catch (error) {
            console.error('[OptimizedStorage] 保存到磁盘失败:', error);
        }
    }
    
    loadFromDisk(key) {
        try {
            const filePath = path.join(this.storageDir, `${key}.json`);
            if (fs.existsSync(filePath)) {
                const data = fs.readFileSync(filePath, 'utf8');
                return JSON.parse(data);
            }
        } catch (error) {
            console.error('[OptimizedStorage] 从磁盘加载失败:', error);
        }
        return null;
    }
    
    existsOnDisk(key) {
        const filePath = path.join(this.storageDir, `${key}.json`);
        return fs.existsSync(filePath);
    }
    
    deleteFromDisk(key) {
        try {
            const filePath = path.join(this.storageDir, `${key}.json`);
            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
        } catch (error) {
            console.error('[OptimizedStorage] 删除磁盘文件失败:', error);
        }
    }
    
    clear() {
        this.memoryCache.clear();
        this.accessOrder = [];
        this.accessCount.clear();
        
        try {
            const files = fs.readdirSync(this.storageDir);
            files.forEach(file => {
                if (file.endsWith('.json')) {
                    fs.unlinkSync(path.join(this.storageDir, file));
                }
            });
        } catch (error) {
            console.error('[OptimizedStorage] 清除存储失败:', error);
        }
    }
    
    getStats() {
        let diskSize = 0;
        let diskCount = 0;
        
        try {
            const files = fs.readdirSync(this.storageDir);
            files.forEach(file => {
                if (file.endsWith('.json')) {
                    const filePath = path.join(this.storageDir, file);
                    const stats = fs.statSync(filePath);
                    diskSize += stats.size;
                    diskCount++;
                }
            });
        } catch (error) {
            console.error('[OptimizedStorage] 获取磁盘统计失败:', error);
        }
        
        return {
            memoryItems: this.memoryCache.size,
            diskItems: diskCount,
            totalMemorySize: this.memoryCache.size * 100,
            totalDiskSize: diskSize,
            maxMemoryItems: this.maxMemoryItems,
            maxDiskItems: this.maxDiskItems
        };
    }
    
    optimizeDiskStorage() {
        try {
            const files = fs.readdirSync(this.storageDir);
            const items = [];
            
            files.forEach(file => {
                if (file.endsWith('.json')) {
                    const filePath = path.join(this.storageDir, file);
                    const stats = fs.statSync(filePath);
                    items.push({ file, path: filePath, atime: stats.atime, size: stats.size });
                }
            });
            
            items.sort((a, b) => a.atime - b.atime);
            
            const excessCount = items.length - this.maxDiskItems;
            if (excessCount > 0) {
                for (let i = 0; i < excessCount; i++) {
                    fs.unlinkSync(items[i].path);
                }
                console.log(`[OptimizedStorage] 清理了 ${excessCount} 个过期磁盘项`);
            }
        } catch (error) {
            console.error('[OptimizedStorage] 优化磁盘存储失败:', error);
        }
    }
    
    batchSave(items) {
        items.forEach(item => {
            this.set(item.id, item.data, item.metadata);
        });
    }
    
    batchGet(ids) {
        return ids.map(id => this.get(id)).filter(item => item !== null);
    }
}

module.exports = OptimizedStorage;
