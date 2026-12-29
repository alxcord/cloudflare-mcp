# Batida do MikroTik para o Worker heartbeat, a cada 5 minutos.
# Troque SEU_ENDERECO, SEU_TOKEN e a lista de aparelhos antes de colar no terminal do Winbox.
#   SEU_ENDERECO  heartbeat.<seu-usuario>.workers.dev
#   SEU_TOKEN     o mesmo valor do secret HEARTBEAT_TOKEN

/system script add name=heartbeat policy=read,write,test dont-require-permissions=no source={
    # Aparelhos sempre ligados para vigiar: "nome"="IP" ou "nome"="MAC". Deixe {} para nenhum.
    # Use o MAC (maiúsculas, com dois-pontos) para aparelho sem IP reservado no DHCP:
    # o script acha o IP atual dele na tabela ARP.
    :local vigiar {"exemplo1"="192.168.0.10"; "exemplo2"="AA:BB:CC:DD:EE:FF"}
    # Interface e faixa da rede local, usadas para procurar um MAC que sumiu da tabela ARP
    :local interface "ether1"
    :local faixa "192.168.0.0/24"

    # Ping de cada aparelho: responde se voltou pelo menos 1 de 3
    :local dispositivos ({})
    :foreach nome,alvo in=$vigiar do={
        :local respostas 0
        :if ([:typeof [:find $alvo ":"]] = "num") do={
            # MAC: pinga cada IP que a tabela ARP liga a ele. Se nenhum responde, varre a
            # rede uma vez (o IP pode ter mudado) e tenta de novo
            :for tentativa from=1 to=2 do={
                :if ($respostas = 0) do={
                    :foreach a in=[/ip arp find where mac-address=$alvo] do={
                        :do { :set respostas ($respostas + [/ping [/ip arp get $a address] count=3 interval=300ms]) } on-error={}
                    }
                    :if ($respostas = 0 && $tentativa = 1) do={
                        :do { /tool ip-scan interface=$interface address-range=$faixa duration=10s } on-error={}
                    }
                }
            }
        } else={
            :do { :set respostas [/ping $alvo count=3 interval=300ms] } on-error={}
        }
        :set ($dispositivos->$nome) ($respostas > 0)
    }

    # Dados do próprio MikroTik. Campos novos podem entrar aqui sem mudar o Worker
    :local r [/system resource get]
    :local dados {"versao"=($r->"version"); "ligadoHa"=[:tostr ($r->"uptime")]; \
        "cpu"=($r->"cpu-load"); "memLivre"=($r->"free-memory"); "memTotal"=($r->"total-memory"); \
        "dnsCacheUsado"=[/ip dns get cache-used]; "dispositivos"=$dispositivos}

    :do {
        /tool fetch url="https://SEU_ENDERECO/beat" http-method=post \
            http-header-field="Authorization: Bearer SEU_TOKEN,Content-Type: application/json" \
            http-data=[:serialize to=json value=$dados] check-certificate=yes output=none
    } on-error={
        :log warning "heartbeat: falha ao enviar"
    }
}

# Agendador: roda a cada 5 minutos, contados de quando o MikroTik liga
/system scheduler add name=heartbeat interval=5m start-time=startup \
    policy=read,write,test on-event="/system script run heartbeat"
