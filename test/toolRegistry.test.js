'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseBingRss } = require('../src/core/toolRegistry');

// 造一段 Bing format=rss 的结构化输出（含 channel 级 link、CDATA、HTML 实体、缺字段等边界）
const RSS = [
    '<?xml version="1.0" encoding="utf-8" ?>',
    '<rss version="2.0"><channel>',
    '<title>必应：test</title>',
    '<link>http://www.bing.com:80/search?q=test</link>',
    '<description>搜索结果</description>',
    '<item><title>T1 &amp; Co</title><link>https://a.com/?a=1&amp;b=2</link>',
    '<description>desc <b>1</b></description></item>',
    '<item><title><![CDATA[T2]]></title><link>https://b.com</link></item>',
    '<item><title>无链接</title><description>x</description></item>',
    '</channel></rss>'
].join('');

test('parseBingRss：解析 item 的标题/链接/摘要，解实体、去 CDATA、剥 HTML', () => {
    const results = parseBingRss(RSS, 10);
    assert.equal(results.length, 2);
    assert.deepEqual(results[0], { title: 'T1 & Co', url: 'https://a.com/?a=1&b=2', content: 'desc 1' });
    assert.deepEqual(results[1], { title: 'T2', url: 'https://b.com', content: '' });
});

test('parseBingRss：只取 <item>，忽略 channel 级 title/link/description', () => {
    const results = parseBingRss(RSS, 10);
    assert.ok(results.every(item => !item.url.includes('bing.com')));
});

test('parseBingRss：遵循 max 上限', () => {
    assert.equal(parseBingRss(RSS, 1).length, 1);
});

test('parseBingRss：空/异常输入返回空数组', () => {
    assert.deepEqual(parseBingRss('', 5), []);
    assert.deepEqual(parseBingRss(null, 5), []);
    assert.deepEqual(parseBingRss('<rss><channel></channel></rss>', 5), []);
});
