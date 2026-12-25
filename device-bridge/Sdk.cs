// The parts of the supplied SBXPC SDK (SBXPCDLL64.dll) that the bridge uses. 64-bit only.
// Signatures follow the SDK's own C# sample; GetDeviceModel follows the reference manual, section 3.62.
using System;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

static class Sdk
{
    const string Dll = "SBXPCDLL64.dll";
    const UnmanagedType Bstr = UnmanagedType.BStr;

    [DllImport(Dll, EntryPoint = "_DotNET")] public static extern void DotNet();
    [DllImport(Dll, EntryPoint = "_ConnectTcpip")] static extern byte connect(int machine, [MarshalAs(Bstr)] ref string ip, int port, int password);
    [DllImport(Dll, EntryPoint = "_Disconnect")] public static extern void Disconnect(int machine);
    [DllImport(Dll, EntryPoint = "_EnableDevice")] static extern byte enable(int machine, byte on);
    [DllImport(Dll, EntryPoint = "_GetLastError")] static extern byte lastError(int machine, out int code);
    [DllImport(Dll, EntryPoint = "_GetSerialNumber")] static extern byte serial(int machine, [MarshalAs(Bstr)] ref string value);
    [DllImport(Dll, EntryPoint = "_GetProductCode")] static extern byte product(int machine, [MarshalAs(Bstr)] ref string value);
    [DllImport(Dll, EntryPoint = "_GetDeviceModel")] static extern byte model(int machine, out int bigUserId, out int company, out int type, out int version);
    [DllImport(Dll, EntryPoint = "_GetDeviceStatus")] static extern byte status(int machine, int kind, out int value);
    [DllImport(Dll, EntryPoint = "_GetBackupNumber")] public static extern int FingersPerUser(int machine);
    [DllImport(Dll, EntryPoint = "_GetDeviceTime")] static extern byte time(int machine, out int y, out int mo, out int d, out int h, out int mi, out int s, out int weekday);
    [DllImport(Dll, EntryPoint = "_GeneralOperationXML")] static extern byte xml(int machine, [MarshalAs(Bstr)] ref string request);
    [DllImport(Dll, EntryPoint = "_XML_AddString")] static extern byte xmlAddString([MarshalAs(Bstr)] ref string xml, [MarshalAs(Bstr)] string tag, [MarshalAs(Bstr)] string value);
    [DllImport(Dll, EntryPoint = "_XML_AddLong")] static extern byte xmlAddLong([MarshalAs(Bstr)] ref string xml, [MarshalAs(Bstr)] string tag, int value);

    // Users: ReadAllUserID loads the list into this computer's memory, then NextUser returns one enrolled item at a time (no templates).
    [DllImport(Dll, EntryPoint = "_ReadAllUserID")] static extern byte readUsers(int machine);
    [DllImport(Dll, EntryPoint = "_GetAllUserID")] static extern byte nextUser(int machine, out int user, out int userMachine, out int backup, out int privilege, out int enabled);
    // Logs: ReadGLogWithPos loads a range of positions into memory, then NextLog returns one record at a time.
    [DllImport(Dll, EntryPoint = "_ReadGLogWithPos")] static extern byte readLogs(int machine, int start, int end);
    [DllImport(Dll, EntryPoint = "_GetGeneralLogData")] static extern byte nextLog(int machine, out int logMachine, out int user, out int userMachine, out int verify, out int y, out int mo, out int d, out int h, out int mi, out int s);

    [DllImport(Dll, EntryPoint = "_DeleteEnrollData")] static extern byte deleteItem(int machine, int user, int userMachine, int backup);
    [DllImport(Dll, EntryPoint = "_GetUserName1")] static extern byte userName(int machine, int user, out IntPtr value);

    public static bool Connect(int machine, string ip, int port, int password) { return connect(machine, ref ip, port, password) > 0; }
    public static bool Enable(int machine, bool on) { return enable(machine, (byte)(on ? 1 : 0)) > 0; }
    public static bool SerialNumber(int machine, out string value) { value = ""; return serial(machine, ref value) > 0; }
    public static bool ProductCode(int machine, out string value) { value = ""; return product(machine, ref value) > 0; }
    public static bool Model(int machine, out int bigUserId, out int company, out int type, out int version) { return model(machine, out bigUserId, out company, out type, out version) > 0; }
    public static bool Status(int machine, int kind, out int value) { return status(machine, kind, out value) > 0; }
    public static bool Time(int machine, out string value)
    {
        int y, mo, d, h, mi, s, w; bool ok = time(machine, out y, out mo, out d, out h, out mi, out s, out w) > 0;
        value = string.Format("{0:D4}-{1:D2}-{2:D2} {3:D2}:{4:D2}:{5:D2}", y, mo, d, h, mi, s); return ok;
    }

    public static bool ReadUsers(int machine) { return readUsers(machine) > 0; }
    public static bool NextUser(int machine, out int user, out int backup, out int privilege, out int enabled) { int m; return nextUser(machine, out user, out m, out backup, out privilege, out enabled) > 0; }
    public static bool ReadLogs(int machine, int start, int end) { return readLogs(machine, start, end) > 0; }
    public static bool NextLog(int machine, out int user, out int verify, out string when)
    {
        int lm, um, y, mo, d, h, mi, s; bool ok = nextLog(machine, out lm, out user, out um, out verify, out y, out mo, out d, out h, out mi, out s) > 0;
        when = string.Format("{0:D4}-{1:D2}-{2:D2} {3:D2}:{4:D2}:{5:D2}", y, mo, d, h, mi, s); return ok;
    }

    [DllImport(Dll, EntryPoint = "_SetUserName1")] static extern byte setUserName(int machine, int user, ref IntPtr value);
    public static bool SetUserName(int machine, int user, string name) { IntPtr p = Marshal.StringToHGlobalUni(name); IntPtr given = p; try { return setUserName(machine, user, ref p) > 0; } finally { Marshal.FreeHGlobal(given); } }
    public static bool UserName(int machine, int user, out string value) { IntPtr p; bool ok = userName(machine, user, out p) > 0; value = ok && p != IntPtr.Zero ? Marshal.PtrToStringUni(p) : ""; return ok; }
    // The range of log positions on the device. The end is not included, here and in ReadLogs.
    public static bool LogRange(int machine, out int start, out int end)
    {
        string xml; start = end = 0; if (!Request(machine, "GetGLogPosInfo", out xml)) return false;
        var c = Regex.Match(xml ?? "", @"<LogCount>(\d+)<"); var s = Regex.Match(xml ?? "", @"<StartPos>(\d+)<"); if (!c.Success || !s.Success) return false;
        start = int.Parse(s.Groups[1].Value); end = start + int.Parse(c.Groups[1].Value); return true;
    }

    // Face registration on the device: opens its face screen for a user, asks whether it is still open, or closes it. Gives the device's own answer.
    public static string StartFace(int machine, int user) { string xml; return Request(machine, "RemoteEnroll", out xml, user) ? Result(xml) : LastError(machine); }
    public static bool FaceScreenOpen(int machine) { string xml; return Request(machine, "QueryRemoteEnrollStatus", out xml) && Result(xml) == "RemoteEnrollAlreadyStarted"; }
    public static void CloseFaceScreen(int machine) { string xml; Request(machine, "ExitRemoteEnroll", out xml); }
    static string Result(string xml) { var m = Regex.Match(xml ?? "", @"<ResultCode>([^<]*)<"); return m.Success ? m.Groups[1].Value : "no answer"; }
    // Deletes one user's face from the device. Their other items stay.
    public static bool DeleteFace(int machine, int user) { return deleteItem(machine, user, machine, Face) > 0; }
    public const int Face = 17;

    // Sends a request and returns the device's XML answer. Only face registration names a user.
    public static bool Request(int machine, string name, out string answer, int faceOf = 0)
    {
        answer = null;
        xmlAddString(ref answer, "REQUEST", name); xmlAddString(ref answer, "MSGTYPE", "request"); xmlAddLong(ref answer, "MachineID", machine);
        if (faceOf > 0) { xmlAddLong(ref answer, "UserID", faceOf); xmlAddString(ref answer, "Backup", "RemoteEnrollFace"); }
        return xml(machine, ref answer) > 0;
    }

    public static string LastError(int machine)
    {
        int code; if (lastError(machine, out code) == 0) return "unknown error";
        string[] text = { "no error reported", "cannot open the serial port", "error sending data", "error receiving data", "invalid parameter", "the device refused the operation", "no more data" };
        return (code >= 0 && code < text.Length ? text[code] : "unknown error") + " (SDK code " + code + ")";
    }
}
