@echo off
rem Builds dist\probe.exe and dist\bridge.exe with the C# compiler that comes with Windows and puts the SDK's 64-bit DLLs beside it.
rem Usage: build.cmd ["folder that holds SBXPCDLL64.dll"]
setlocal
cd /d "%~dp0"
set "SDK=%~1"
if "%SDK%"=="" set "SDK=..\..\Z500 sdk\SDK20180628-1\20180622_SDK\SDK\Sample_M50\C#_SBXPCDLL_Sample\SBXPCDLLSampleCSharp"
if not exist "%SDK%\SBXPCDLL64.dll" echo SBXPCDLL64.dll was not found in "%SDK%" & exit /b 1
if not exist dist mkdir dist
for %%f in (SBXPCDLL64.dll SBPCCOMM64.dll GEN_FONT64.dll) do copy /y "%SDK%\%%f" dist\ >nul || exit /b 1
"%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /platform:x64 /optimize+ /warnaserror+ /out:dist\probe.exe Sdk.cs Probe.cs || exit /b 1
"%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /platform:x64 /optimize+ /warnaserror+ /out:dist\bridge.exe Sdk.cs Bridge.cs || exit /b 1
echo Built dist\probe.exe and dist\bridge.exe
