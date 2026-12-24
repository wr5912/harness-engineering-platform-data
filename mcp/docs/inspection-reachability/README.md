# 可达性检查（inspection-reachability）

按规则或明确指定的范围核查路径，分别记录路径计算和 ACL 判断。规则确实为空时可补充必要信息，规则读取失败时保留未知。核查范围限于规则或授权指定的对象。

结果来自配置推导。端口、协议、NAT、策略或路径信息不足时注明限制，不推断实际网络连通性，也不发起主动探测。

- [调用与依赖定义](../../compositions/inspection-reachability/composition.json)
- [原生执行流程](../../compositions/inspection-reachability/flow.json)
- [Python 业务组件](../../compositions/inspection-reachability/src/reachability.py)
