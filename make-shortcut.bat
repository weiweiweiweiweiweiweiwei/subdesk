@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$d=[Environment]::GetFolderPath('Desktop'); $s=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $d 'SubDesk.lnk')); $s.TargetPath=(Join-Path $env:WINDIR 'System32\wscript.exe'); $s.Arguments=[char]34+'%~dp0SubDesk.vbs'+[char]34; $s.WorkingDirectory='%~dp0'; $s.IconLocation='%~dp0static\icon.ico'; $s.Description='SubDesk subtitle editor'; $s.Save()"
echo Desktop shortcut "SubDesk" created.
pause
