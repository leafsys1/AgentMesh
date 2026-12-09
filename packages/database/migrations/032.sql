-- 现场会用堡垒机域名登记资源（例如 bastion.aiops.baai.ac.cn），inet 列存不下域名，改为文本。
ALTER TABLE resources
  ALTER COLUMN ip_address TYPE text USING host(ip_address),
  ALTER COLUMN jump_host TYPE text USING host(jump_host);
