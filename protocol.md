# 设备资料

pad 款式 old 发送 coil、boot、seq、cycle、txWatts、qualityFactor、tempC 和实际 outputMode。新的收端还按 receiver、boot、cycle 返回 rxWatts 与 estimatedOffset。episode 为实物就位区间，接收器短标识与位置事实都可能重复，换物不沿用测量。
cleanReference 按物理线圈和被人工确认的偏位范围给无外物的损耗与品质因数上界/下界，可在范围之间保守解释。guardUnits 提供模拟异常上限、可用低档上限及独立温度限制。conflicts 上同一个 probeWindow 内的两个线圈组合不能用来取得独立损耗见证；同一周期的不同端数据要与 mode、接收器和 episode 关联。steps 对应 实际低档或停止回告，控制消息目标本身不能作为输出证明。独立设备可用本机 TCP JSON 行来件，也能分片传输。
