import ctypes, json, shutil, time
from ctypes import wintypes

class Mem(ctypes.Structure):
    _fields_ = [("length",wintypes.DWORD),("load",wintypes.DWORD)] + [
        (k,ctypes.c_ulonglong) for k in ("physical","available","commitLimit","commitFree","virtual","virtualFree","extended")]

def sample(stop, path):
    total0 = idle0 = None
    with path.open("a", buffering=1) as log:
        while not stop.is_set():
            idle,kernel,user = (ctypes.c_ulonglong() for _ in range(3))
            if not ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle),ctypes.byref(kernel),ctypes.byref(user)): raise ctypes.WinError()
            m=Mem()
            m.length=ctypes.sizeof(m)
            if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m)): raise ctypes.WinError()
            total = kernel.value+user.value
            if total0 is not None and total>total0:
                percent=100*(1-(idle.value-idle0)/(total-total0))
                print(json.dumps(dict(at=time.time()*1000,cpuPct=round(percent,2),physical=m.physical,available=m.available,
                    commitLimit=m.commitLimit,commitFree=m.commitFree,freeC=shutil.disk_usage("C:/").free,freeE=shutil.disk_usage("E:/").free)),file=log)
            total0,idle0=total,idle.value
            stop.wait(1)
