# 移动端白屏排查结论

**根因**：首屏样式在 375px 以下引用了未打包的 CSS 变量，导致容器高度塌陷为 0。

## 证据

- 复现设备：iPhone 13 / Safari 16.4，必现
- 控制台报错：`Uncaught ReferenceError: --card-gap is not defined`
- 构建产物里该变量只出现在 `theme.desktop.css`，移动端入口未引入

## 修复方案

1. 把 CSS 变量上提到 `theme.base.css`
2. 移动端入口显式引入 base
3. 加一条 375px 截图快照，防止回归

```css
:root {
  --card-gap: 12px;
}
.card { margin-bottom: var(--card-gap); }
```

> 备注：同类问题在 768px 断点也潜伏过，这次一并提上去。
