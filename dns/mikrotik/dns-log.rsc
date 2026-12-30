# Envia as consultas DNS do MikroTik para o Worker mcp-dns, a cada 5 minutos.
# Troque SEU_ENDERECO (mcp-dns.<seu-usuario>.workers.dev) antes de colar no terminal do Winbox.
# A chave fica no script chave-ingest (só o valor), criado uma vez:
#   /system script add name=chave-ingest policy=read source="INGEST_TOKEN"

# Buffer próprio na memória RAM: não ocupa o log normal e não grava na flash
/system logging action add name=dnslog target=memory memory-lines=5000
# Só as linhas de consulta entram no buffer, para caber mais tempo nele
/system logging add topics=dns,!packet regex="query from" action=dnslog

# O script fica entre chaves, então as variáveis :local valem até o fim dele
/system script add name=dns-log policy=read,write,test dont-require-permissions=no source={
    # Última linha já enviada (fica na memória até reiniciar)
    :global dnsLogUltimo

    # Não deixa duas execuções ao mesmo tempo, para não enviar em dobro
    :if ([:len [/system script job find where script="dns-log"]] > 1) do={ :error "dns-log: ja em execucao" }

    # Linhas que estão no buffer, da mais antiga para a mais nova
    :local ids [/log find where buffer=dnslog]
    :local total [:len $ids]

    # Continua depois da última enviada. Se ela já saiu do buffer, envia tudo
    :local inicio 0
    :if ([:len $dnsLogUltimo] > 0) do={
        :local achada [:find $ids $dnsLogUltimo]
        :if ([:typeof $achada] = "num") do={ :set inicio ($achada + 1) }
    }

    # Até 2 lotes por vez, cada um abaixo do limite de 64 KB do fetch
    :local lote 0
    :while ($inicio < $total && $lote < 2) do={
        :local corpo ""
        :local i $inicio
        :while ($i < $total && [:len $corpo] < 55000) do={
            # A linha pode ter saído do buffer durante a leitura: nesse caso, pula
            :do {
                :local linha [/log get ($ids->$i)]
                :set corpo ($corpo . ($linha->"time") . " " . ($linha->"message") . "\n")
            } on-error={}
            :set i ($i + 1)
        }
        :do {
            /tool fetch url="https://SEU_ENDERECO/ingest" http-method=post \
                http-header-field=("Authorization: Bearer " . [/system script get [find name=chave-ingest] source] . ",Content-Type: text/plain") \
                http-data=$corpo check-certificate=yes output=none
            # Só avança se o Worker confirmou; se falhar, reenvia na próxima vez
            :set dnsLogUltimo ($ids->($i - 1))
            :set inicio $i
            :set lote ($lote + 1)
        } on-error={
            :log warning "dns-log: falha ao enviar"
            :set lote 2
        }
    }
}

# Agendador: roda a cada 5 minutos, contados de quando o MikroTik liga
# A permissão "policy" é necessária: sem ela o RouterOS não guarda a variável
# global entre uma execução e outra, e o log inteiro seria reenviado sempre
/system scheduler add name=dns-log interval=5m start-time=startup \
    policy=read,write,test,policy on-event="/system script run dns-log"
