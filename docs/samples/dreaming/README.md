# 做梦的最小真实案例

不是编的样例。输入是这条仓库里真实发生过的三次事故报告（`config row changed since the form was read`、`bot 不理我`、`bot 只认 onebot 的主人`），按 `docs/plans/2026-11-11-dreaming.md` §5.5 的四步跑一遍，产出下面这套文件。

```
memory/
├── MEMORY.md                        注入用的索引，一行一条
├── topics/triage-layers.md          正文，模型按需读
└── dreams/2026-11-11/
    ├── report.md                    给人看的一页
    └── rejected.md                  拒了什么、为什么
```

`recall.mjs` 是真能跑的检索（无依赖、无向量库）：

```
node docs/samples/dreaming/recall.mjs "bot 不回消息"
```

规模说明：这里是一次最小运行（十几条事件），不是 §5.9 里那种 312 条的一夜。它的用途是看清楚**产物长什么样**和**第二天怎么被召回**，不是复现一天的流量。
