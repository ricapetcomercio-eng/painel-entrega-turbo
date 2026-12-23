@echo off
REM Copia de seguranca do painel. Duplo clique, ou Agendador de Tarefas com: backup_painel.bat auto
chcp 65001 >nul
set SCRIPT=%~dp0backup_painel.py
where py >nul 2>nul
if %ERRORLEVEL%==0 (py "%SCRIPT%") else (python "%SCRIPT%")
set RESULTADO=%ERRORLEVEL%
if not "%1"=="auto" pause
exit /b %RESULTADO%
