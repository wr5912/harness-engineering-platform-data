# 巡检与排故的检查回执

本目录只用于五个只读巡检组合和两个排故组合。LFX 要求每个冻结包只能引用本组合及平台公共模块。修改这里的源码后执行 `python3 mcp/shared/secops-delivery/sync.py --write` 同步到组合目录。无参数执行检查源码和子版本是否一致。发布顺序为基线、互联、漏洞、常规、深度，以及设备离线、业务不通。子版本变更后重新同步父流程，并在业务不通的配置里固定设备离线的版本。历史冻结包不得改写。

- 进度通知包含节点标识和当前绝对进度。回传连接中断时只补送一次。实际检查用本次调用的唯一编号，补送共用原检查的 Promise。已释放的回执拒绝再次执行。下一轮检查使用新编号。
- 不重试普通工具调用。保留原生任务并发、取消和存证检查。单项失败由原生批次按原设备或检查对记录。子巡检回传两次都断开时，上层可以记录此子项失败并汇总其他结果。
- 排故单项查询断连时保留已收集的事实，另列查询失败，依照原有依赖、预算和停止条件决定后续动作。身份核对、权限、持久化、主动取消、无法确认运行归属等异常不能当作有效数据。整个回调服务不可用时不能承诺生成报告。

## 隔离验证

使用已有的 HARNESS_PROGRAM_ROOT、HARNESS_ASSET_ROOT 和 HEP_LFX_PYTHON 环境，从数据仓运行。以下命令不访问现场 SOC。

```sh
python3 mcp/shared/secops-delivery/sync.py
PYTHONPATH="$HARNESS_PROGRAM_ROOT/platform/mcp/lfx" "$HEP_LFX_PYTHON" -m unittest discover -s mcp/shared/secops-delivery
node --import "$HARNESS_PROGRAM_ROOT/platform/mcp/security-operations/test-bootstrap.mjs" --test mcp/shared/secops-delivery/delivery.test.mjs
node mcp/shared/secops-delivery/native-replay.mjs
```

批次用 LFX 的子流程执行器。带循环的排故主流程用平台的流式执行入口。断连仅在测试进程内注入，不写回组合及历史制品。
